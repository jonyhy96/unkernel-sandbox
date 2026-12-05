import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  createSandboxServer,
  isOciImageReference,
  MockBackend,
  OciImageResolver,
  parseOciEnv,
  parseOciReference,
  parseWwwAuthenticate,
  resolveEntrypointArgv,
  Sandbox,
  SandboxManager,
  selectArm64Manifest,
} from "../src/index.js";

const execFileAsync = promisify(execFile);

describe("Core: OCI Image Reference Parsing & Registry v2 Resolver", () => {
  it("parses Docker Hub, custom registry, and digest OCI references accurately", () => {
    assert.equal(isOciImageReference("alpine"), false);
    assert.equal(isOciImageReference("debian"), false);
    assert.equal(isOciImageReference("base"), false);
    assert.equal(isOciImageReference("/tmp/local.erofs"), false);
    assert.equal(isOciImageReference("alpine:3.20"), true);
    assert.equal(isOciImageReference("python:3.12-alpine"), true);
    assert.equal(isOciImageReference("ghcr.io/org/agent:v1"), true);
    assert.equal(isOciImageReference({ oci: "node:22-alpine" }), true);

    assert.deepEqual(parseOciReference("python:3.12-alpine"), {
      registry: "registry-1.docker.io",
      repository: "library/python",
      reference: "3.12-alpine",
      isDigest: false,
      canonical: "registry-1.docker.io/library/python:3.12-alpine",
    });
    assert.deepEqual(parseOciReference("myorg/agent:v2"), {
      registry: "registry-1.docker.io",
      repository: "myorg/agent",
      reference: "v2",
      isDigest: false,
      canonical: "registry-1.docker.io/myorg/agent:v2",
    });
    assert.deepEqual(parseOciReference("ghcr.io/acme/sandbox:1.0"), {
      registry: "ghcr.io",
      repository: "acme/sandbox",
      reference: "1.0",
      isDigest: false,
      canonical: "ghcr.io/acme/sandbox:1.0",
    });
    assert.equal(
      parseOciReference("docker.io/alpine:3.20").canonical,
      "registry-1.docker.io/library/alpine:3.20"
    );

    const ch = parseWwwAuthenticate(
      'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/alpine:pull"'
    );
    assert.equal(ch.scheme, "bearer");
    assert.equal(ch.params.realm, "https://auth.docker.io/token");
    assert.equal(ch.params.service, "registry.docker.io");

    const arm = selectArm64Manifest({
      manifests: [
        { digest: "sha256:amd", platform: { os: "linux", architecture: "amd64" } },
        {
          digest: "sha256:att",
          platform: { os: "linux", architecture: "arm64" },
          annotations: { "vnd.docker.reference.type": "attestation-manifest" },
        },
        { digest: "sha256:arm", platform: { os: "linux", architecture: "arm64", variant: "v8" } },
      ],
    });
    assert.equal(arm.digest, "sha256:arm");

    assert.deepEqual(parseOciEnv(["PATH=/usr/local/bin:/bin", "FOO=bar=baz"]), {
      PATH: "/usr/local/bin:/bin",
      FOO: "bar=baz",
    });

    assert.throws(() => parseOciReference("bad image ref"), /Invalid OCI image reference/);
  });

  it("handles 401 Bearer auth, whiteout layers, kwroot packing, config metadata, disk caching, and rejects amd64-only images", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "usbx-oci-unit-"));
    const cacheDir = path.join(tmp, "cache");
    const layer1Dir = path.join(tmp, "l1");
    const layer2Dir = path.join(tmp, "l2");

    try {
      // Build two real tar.gz layers: layer 1 creates /etc/old.txt + /app/hello.txt, layer 2 whiteouts /etc/old.txt
      await fs.mkdir(path.join(layer1Dir, "etc"), { recursive: true });
      await fs.mkdir(path.join(layer1Dir, "app"), { recursive: true });
      await fs.writeFile(path.join(layer1Dir, "etc/old.txt"), "delete-me");
      await fs.writeFile(path.join(layer1Dir, "app/hello.txt"), "hi-oci");

      await fs.mkdir(path.join(layer2Dir, "etc"), { recursive: true });
      await fs.writeFile(path.join(layer2Dir, "etc/.wh.old.txt"), "");
      await fs.writeFile(path.join(layer2Dir, "etc/new.txt"), "fresh");

      const l1Tar = path.join(tmp, "l1.tar.gz");
      const l2Tar = path.join(tmp, "l2.tar.gz");
      await execFileAsync("tar", ["-czf", l1Tar, "-C", layer1Dir, "."]);
      await execFileAsync("tar", ["-czf", l2Tar, "-C", layer2Dir, "."]);
      const l1Buf = await fs.readFile(l1Tar);
      const l2Buf = await fs.readFile(l2Tar);

      let fetchCalls = 0;
      const fakeFetch = async (url, init = {}) => {
        fetchCalls++;
        const u = String(url);
        if (u.startsWith("https://auth.example.test/token")) {
          return new Response(JSON.stringify({ token: "tok-123" }), { status: 200 });
        }
        // Require Bearer token on registry calls
        if (init.headers?.authorization !== "Bearer tok-123") {
          return new Response("unauthorized", {
            status: 401,
            headers: {
              "www-authenticate":
                'Bearer realm="https://auth.example.test/token",service="reg",scope="repo:pull"',
            },
          });
        }
        if (u.endsWith("/manifests/amd64only")) {
          return new Response(
            JSON.stringify({
              manifests: [{ digest: "sha256:amd", platform: { os: "linux", architecture: "amd64" } }],
            }),
            { status: 200 }
          );
        }
        if (u.endsWith("/manifests/v1")) {
          return new Response(
            JSON.stringify({
              manifests: [
                { digest: "sha256:arm64manifest", platform: { os: "linux", architecture: "arm64" } },
              ],
            }),
            { status: 200 }
          );
        }
        if (u.endsWith("/manifests/sha256:arm64manifest")) {
          return new Response(
            JSON.stringify({
              config: { digest: "sha256:cfg1" },
              layers: [
                { digest: "sha256:l1", mediaType: "application/vnd.oci.image.layer.v1.tar+gzip" },
                { digest: "sha256:l2", mediaType: "application/vnd.oci.image.layer.v1.tar+gzip" },
              ],
            }),
            { status: 200, headers: { "docker-content-digest": "sha256:arm64manifest" } }
          );
        }
        if (u.endsWith("/blobs/sha256:cfg1")) {
          return new Response(
            JSON.stringify({
              architecture: "arm64",
              config: {
                Env: ["PATH=/usr/local/bin:/bin", "APP_ENV=prod"],
                WorkingDir: "/app",
                User: "1000",
                Entrypoint: ["/usr/bin/env", "python3"],
                Cmd: ["-m", "http.server", "8000"],
              },
            }),
            { status: 200 }
          );
        }
        if (u.endsWith("/blobs/sha256:l1")) return new Response(l1Buf, { status: 200 });
        if (u.endsWith("/blobs/sha256:l2")) return new Response(l2Buf, { status: 200 });
        return new Response("not found", { status: 404 });
      };

      const resolver = new OciImageResolver({ cacheDir, fetchImpl: fakeFetch });

      // 1. amd64-only image rejected with clear 400 UNSUPPORTED_IMAGE_ARCH
      await assert.rejects(
        () => resolver.resolve("reg.example.test/org/app:amd64only"),
        (err) => err.code === "UNSUPPORTED_IMAGE_ARCH" && err.statusCode === 400
      );

      // 2. First pull builds cached kwroot ext4/erofs image and extracts OCI config
      const first = await resolver.resolve("reg.example.test/org/app:v1");
      assert.equal(first.fromCache, false);
      assert.ok(first.fsType === "erofs" || first.fsType === "ext4");
      assert.equal(first.workingDir, "/app");
      assert.equal(first.user, "1000");
      assert.equal(first.env.APP_ENV, "prod");
      assert.deepEqual(first.entrypoint, ["/usr/bin/env", "python3"]);
      assert.deepEqual(first.cmd, ["-m", "http.server", "8000"]);
      const st = await fs.stat(first.diskPath);
      assert.ok(st.size > 0);

      // 3. Second resolve hits warm tag + disk cache with ZERO network calls
      const callsBefore = fetchCalls;
      const second = await resolver.resolve("reg.example.test/org/app:v1");
      assert.equal(second.fromCache, true);
      assert.equal(second.diskPath, first.diskPath);
      assert.equal(fetchCalls - callsBefore, 0, "Expected warm tag cache hit to make 0 network calls");

      // 4. Fresh resolver instance (cold tag cache) still hits disk cache without downloading blobs
      const freshResolver = new OciImageResolver({ cacheDir, fetchImpl: fakeFetch });
      const callsBeforeCold = fetchCalls;
      const third = await freshResolver.resolve("reg.example.test/org/app:v1");
      assert.equal(third.fromCache, true);
      assert.equal(third.diskPath, first.diskPath);
      assert.ok(fetchCalls - callsBeforeCold <= 3, "Expected disk cache hit to skip arm64 manifest & layer blobs");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("follows K8s/OCI ENTRYPOINT + CMD override rules and streams entrypoint logs via GET /logs", async () => {
    const vmStub = { ociEntrypoint: ["python3"], ociCmd: ["app.py", "--port", "8000"] };
    assert.deepEqual(resolveEntrypointArgv({}, vmStub), ["python3", "app.py", "--port", "8000"]);
    assert.deepEqual(resolveEntrypointArgv({ cmd: ["worker.py"] }, vmStub), ["python3", "worker.py"]);
    assert.deepEqual(resolveEntrypointArgv({ entrypoint: ["node", "index.js"] }, vmStub), [
      "node",
      "index.js",
    ]);
    assert.deepEqual(
      resolveEntrypointArgv({ entrypoint: ["node"], cmd: ["server.js"] }, vmStub),
      ["node", "server.js"]
    );
    assert.deepEqual(resolveEntrypointArgv({ runEntrypoint: false }, vmStub), []);
    assert.deepEqual(resolveEntrypointArgv({ entrypoint: null }, vmStub), []);

    const manager = new SandboxManager({ backend: new MockBackend() });
    const server = createSandboxServer({ manager });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address();
    try {
      const sbx = await Sandbox.create({
        baseUrl: `http://127.0.0.1:${port}`,
        image: "alpine",
        entrypoint: ["echo", "oci-service-started"],
      });
      await new Promise((r) => setTimeout(r, 40));
      const logRes = await sbx.logs();
      assert.match(logRes.stdout, /oci-service-started/);
      assert.deepEqual(logRes.entrypoint.argv, ["echo", "oci-service-started"]);
      await sbx.kill();
    } finally {
      await manager.close();
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });
});

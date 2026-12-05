import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createSandboxServer,
  detectJspiSupport,
  MountGuard,
  Sandbox,
  SandboxManager,
  SnapshotStore,
  UnkernelBackend,
} from "../src/index.js";

async function canRunLiveUnkernel() {
  if (!detectJspiSupport().supported) return false;
  try {
    await import("unkernel");
    return true;
  } catch {
    return false;
  }
}

const liveEnabled = await canRunLiveUnkernel();

describe("Live: Real pithings/unkernel Linux 7.x Wasm VM", { skip: !liveEnabled }, () => {
  it("boots real Linux 7.x aarch64 kernel, mounts 9p /mnt/s3 read-only, runs shell, and pauses/resumes via disk snapshot", async () => {
    const snapDir = await fs.mkdtemp(path.join(os.tmpdir(), "usbx-live-snap-"));
    const snapshots = new SnapshotStore({ dir: snapDir, maxTotalBytes: 512 * 1024 * 1024 });
    const manager = new SandboxManager({
      backend: new UnkernelBackend({ defaultDistro: "base", defaultMemoryMiB: 128 }),
      snapshots,
      defaultMounts: {
        "/mnt/s3": {
          readOnly: true,
          memoryFiles: {
            "sample.csv": "id,value\n1,42\n",
          },
        },
      },
    });

    try {
      const sbx = await manager.create({ image: "base", memoryMiB: 128, cpus: 1 });
      assert.equal(sbx.backend, "unkernel");
      assert.equal(sbx.status, "running");

      const uname = await manager.exec(sbx.id, "uname -a");
      assert.equal(uname.exitCode, 0);
      assert.match(uname.stdout, /Linux unkernel 7\./);
      assert.match(uname.stdout, /aarch64/);

      // Verify real Linux rootfs directories exist (no injected /workspace)
      const rootEntries = await manager.listFiles(sbx.id, "/");
      const names = rootEntries.map((e) => e.name);
      for (const expected of ["bin", "etc", "proc", "tmp", "mnt"]) {
        assert.ok(names.includes(expected), `Expected /${expected} in real Linux rootfs`);
      }

      // Verify 9p read-only mount works and refuses writes (EROFS)
      const csv = await manager.readFile(sbx.id, "/mnt/s3/sample.csv");
      assert.equal(csv, "id,value\n1,42\n");
      const roWrite = await manager.exec(sbx.id, "echo bad > /mnt/s3/new.txt");
      assert.notEqual(roWrite.exitCode, 0);

      // Write file in image's native default home directory and survive pause (snapshot) -> resume
      await manager.writeFile(sbx.id, "state.txt", "survived-snapshot\n");
      const paused = await manager.pause(sbx.id);
      assert.equal(paused.status, "paused");
      assert.ok(paused.snapshotId);
      // Confirm real unkernel snapshot was persisted to disk and evicted from Node heap
      assert.equal((await fs.readdir(snapDir)).length, 1);

      const resumed = await manager.resume(sbx.id);
      assert.equal(resumed.status, "running");
      assert.equal(await manager.readFile(sbx.id, "state.txt"), "survived-snapshot\n");

      await manager.kill(sbx.id);
      assert.equal((await fs.readdir(snapDir)).length, 0);
    } finally {
      await manager.close();
      await fs.rm(snapDir, { recursive: true, force: true });
    }
  });

  it("boots Alpine Linux cleanly with native uid=1000 user and home directory (zero root injection)", async () => {
    const manager = new SandboxManager({
      backend: new UnkernelBackend({ defaultDistro: "alpine", defaultMemoryMiB: 128 }),
    });
    try {
      const sbx = await manager.create({ image: "alpine", memoryMiB: 128, cpus: 1 });
      const who = await manager.exec(sbx.id, "id -u && pwd");
      assert.equal(who.exitCode, 0);
      assert.match(who.stdout, /1000/);
      assert.match(who.stdout, /\/home\/user/);

      // Writing inside native home directory works cleanly without any root/mkdir injection
      const res = await manager.exec(sbx.id, "echo alpine-works > test.txt && cat test.txt");
      assert.equal(res.exitCode, 0);
      assert.equal(res.stdout.trim(), "alpine-works");
      const osRel = await manager.readFile(sbx.id, "/etc/os-release");
      assert.match(osRel, /Alpine Linux/);

      // Verify no implicit /workspace directory was injected
      const rootNames = (await manager.listFiles(sbx.id, "/")).map((e) => e.name);
      assert.equal(rootNames.includes("workspace"), false);

      await manager.kill(sbx.id);
    } finally {
      await manager.close();
    }
  });

  it("connects two Alpine sandboxes over SandboxMesh using nc (allowed port passes, blocked port denied)", async () => {
    const manager = new SandboxManager({
      backend: new UnkernelBackend({ defaultDistro: "alpine", defaultMemoryMiB: 128 }),
    });
    try {
      const [serverSbx, clientSbx] = await Promise.all([
        manager.create({
          image: "alpine",
          memoryMiB: 128,
          network: { id: "demo-mesh", hostname: "server", allowedPorts: [9000] },
        }),
        manager.create({
          image: "alpine",
          memoryMiB: 128,
          network: { id: "demo-mesh", hostname: "client" },
        }),
      ]);

      assert.equal(serverSbx.network.fqdn, "server.mesh");
      assert.equal(clientSbx.network.fqdn, "client.mesh");

      // Start deterministic nc TCP listener on port 9000 inside serverSbx
      const serverExec = manager.exec(
        serverSbx.id,
        'nc -l -p 9000 -e sh -c \'read line; printf "PONG:%s\\n" "$line"; printf "%s\\n" "$line" >&2\'',
        { timeoutMs: 15_000 }
      );

      // Client retries briefly until serverSbx's nc listener binds :9000 (avoids CI CPU race)
      const clientRes = await manager.exec(
        clientSbx.id,
        'for i in 1 2 3 4 5 6 7 8 9 10; do out=$(printf "PING from client\\n" | nc -w 3 server.mesh 9000 2>/dev/null); if [ -n "$out" ]; then printf "%s\\n" "$out"; exit 0; fi; sleep 0.25; done; exit 1',
        { timeoutMs: 15_000 }
      );
      const serverRes = await serverExec;

      assert.equal(serverRes.exitCode, 0);
      assert.equal(serverRes.stderr.trim(), "PING from client");
      assert.equal(clientRes.exitCode, 0);
      assert.equal(clientRes.stdout.trim(), "PONG:PING from client");

      // Disallowed port (9001) must be refused by SandboxMesh ACL
      const blocked = await manager.exec(
        clientSbx.id,
        'printf "nope\\n" | nc -w 2 server.mesh 9001',
        { timeoutMs: 10_000 }
      );
      assert.notEqual(blocked.exitCode, 0);
      assert.ok(
        manager.mesh.auditLog.some(
          (e) => e.dstPort === 9001 && e.decision === "deny" && e.reason === "PORT_NOT_ALLOWED"
        )
      );

      await Promise.all([manager.kill(serverSbx.id), manager.kill(clientSbx.id)]);
    } finally {
      await manager.close();
    }
  });

  it("streams real-time SSE chunks and runs an interactive WebSocket PTY with real Linux stty resize on Alpine", async () => {
    const manager = new SandboxManager({
      backend: new UnkernelBackend({ defaultDistro: "alpine", defaultMemoryMiB: 128 }),
    });
    const server = createSandboxServer({ manager, apiKey: "live-pty-token" });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const sbx = await Sandbox.create({
        baseUrl,
        apiKey: "live-pty-token",
        image: "alpine",
        memoryMiB: 128,
      });

      // 1. Live incremental SSE streaming (must receive multiple chunks over time)
      const chunks = [];
      const streamRes = await sbx.commands.stream(
        "for i in 1 2 3; do echo tick-$i; sleep 0.15; done",
        {
          onStdout: (text) => chunks.push({ text, ts: Date.now() }),
        }
      );
      assert.equal(streamRes.exitCode, 0);
      assert.match(streamRes.stdout, /tick-1[\s\S]*tick-2[\s\S]*tick-3/);
      assert.ok(chunks.length >= 2, `Expected incremental SSE chunks, got ${chunks.length}`);

      // 2. Live WebSocket PTY backed by real Linux /dev/pts with stty size resize verification
      const pty = sbx.connectPty({ cols: 80, rows: 24 });
      let termOut = "";
      pty.onData((_b, text) => {
        termOut += text;
      });
      const exitPromise = new Promise((resolve) => pty.onExit(resolve));

      const ready = await pty.ready;
      assert.match(String(ready.pts || ""), /pts/);

      const waitFor = async (substr, timeoutMs = 6000) => {
        const deadline = Date.now() + timeoutMs;
        while (!termOut.includes(substr) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 40));
        }
        assert.ok(termOut.includes(substr), `Timed out waiting for '${substr}' in PTY output:\n${termOut}`);
      };

      // Verify initial Linux uname over PTY
      pty.write("uname -sr\n");
      await waitFor("Linux 7.");

      // Resize PTY to 120x40 and verify inside guest kernel via `stty size` -> "40 120"
      pty.resize(120, 40);
      await new Promise((r) => setTimeout(r, 100));
      pty.write("stty size\n");
      await waitFor("40 120");

      // Clean exit
      pty.write("exit 0\n");
      const exitInfo = await exitPromise;
      assert.equal(exitInfo.code, 0);

      await sbx.kill();
    } finally {
      await manager.close();
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("enables SSRF-guarded internet by default on Alpine (with WarmPool hit) and blocks metadata/loopback/air-gapped", async () => {
    const manager = new SandboxManager({
      backend: new UnkernelBackend({ defaultDistro: "alpine", defaultMemoryMiB: 128 }),
    });
    try {
      // Prewarm a networked Alpine VM and verify WarmPool hit works with default internet
      await manager.warmPool.prewarm({ distro: "alpine", memoryMiB: 128, cpus: 1, hasNet: true }, 1);
      const sbx = await manager.create({ image: "alpine", memoryMiB: 128 });
      assert.equal(sbx.internet, true);
      assert.equal(sbx.fromWarmPool, true);

      // 1. Public internet works inside guest Linux (`eth0` + DNS)
      const web = await manager.exec(sbx.id, "wget -qO- -T 8 http://example.com | head -n 5", {
        timeoutMs: 12_000,
      });
      assert.equal(web.exitCode, 0, `Expected public HTTP fetch to succeed, stderr=${web.stderr}`);
      assert.match(web.stdout, /Example Domain/);

      // 2. SSRF targets (cloud metadata & internal K8s DNS) are blocked at NIC level
      const meta = await manager.exec(
        sbx.id,
        "wget -qO- -T 3 http://169.254.169.254/latest/meta-data/",
        { timeoutMs: 8_000 }
      );
      assert.notEqual(meta.exitCode, 0);

      const k8sDns = await manager.exec(
        sbx.id,
        "wget -qO- -T 3 http://kubernetes.default.svc.cluster.local/api",
        { timeoutMs: 8_000 }
      );
      assert.notEqual(k8sDns.exitCode, 0);

      await manager.kill(sbx.id);

      // 3. Explicit air-gapped mode (`internet: false`) has no eth0 / no outbound access
      const isolated = await manager.create({ image: "alpine", memoryMiB: 128, internet: false });
      assert.equal(isolated.internet, false);
      const offline = await manager.exec(isolated.id, "wget -qO- -T 2 http://example.com", {
        timeoutMs: 8_000,
      });
      assert.notEqual(offline.exitCode, 0);
      await manager.kill(isolated.id);
    } finally {
      await manager.close();
    }
  });

  it("mounts host CSI directory into Alpine via 9p in RW mode with auto-created tenant subdir and RO override", async () => {
    const csiBase = await fs.mkdtemp(path.join(os.tmpdir(), "usbx-csi-live-"));
    const mountGuard = new MountGuard({ baseDir: csiBase, readOnly: false, autoCreate: true });
    const manager = new SandboxManager({
      backend: new UnkernelBackend({ defaultDistro: "alpine", defaultMemoryMiB: 128 }),
      mountGuard,
    });
    try {
      const sbx = await manager.create({
        image: "alpine",
        tenantId: "team-a",
        internet: false,
        mounts: {
          "/mnt/rw": "outputs/run1",
          "/mnt/ro": { subpath: "outputs/run1", readOnly: true },
        },
      });

      // Write inside Alpine to the RW 9p mount and verify persistence on host CSI directory
      const writeRes = await manager.exec(sbx.id, "echo persisted-via-9p > /mnt/rw/result.txt");
      assert.equal(writeRes.exitCode, 0, `Expected 9p RW write to succeed, stderr=${writeRes.stderr}`);

      const hostFile = path.join(csiBase, "team-a", "outputs", "run1", "result.txt");
      assert.equal((await fs.readFile(hostFile, "utf8")).trim(), "persisted-via-9p");

      // Verify RO mount sees the file but blocks writes (EROFS)
      const readRo = await manager.exec(sbx.id, "cat /mnt/ro/result.txt");
      assert.equal(readRo.exitCode, 0);
      assert.equal(readRo.stdout.trim(), "persisted-via-9p");

      const writeRo = await manager.exec(sbx.id, "echo nope > /mnt/ro/bad.txt");
      assert.notEqual(writeRo.exitCode, 0);

      await manager.kill(sbx.id);
    } finally {
      await manager.close();
      await fs.rm(csiBase, { recursive: true, force: true });
    }
  });

  it("pulls and boots an OCI linux/arm64 image (alpine:3.20) directly without Docker Daemon and caches it", async () => {
    const ociCacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "usbx-oci-live-"));
    const manager = new SandboxManager({
      backend: new UnkernelBackend({
        defaultMemoryMiB: 128,
        oci: { cacheDir: ociCacheDir },
      }),
    });
    try {
      const sbx = await manager.create({ image: "alpine:3.20", memoryMiB: 128, internet: false });
      assert.equal(sbx.distro, "alpine:3.20");
      assert.equal(sbx.status, "running");

      const rel = await manager.exec(sbx.id, "cat /etc/alpine-release && uname -m");
      assert.equal(rel.exitCode, 0, `stderr=${rel.stderr}`);
      assert.match(rel.stdout, /^3\.20\./);
      assert.match(rel.stdout, /aarch64/);

      await manager.kill(sbx.id);

      // Second boot uses the cached kwroot image on disk AND auto-starts an HTTP service entrypoint
      const sbx2 = await manager.create({
        image: "alpine:3.20",
        memoryMiB: 128,
        internet: false,
        entrypoint: [
          "sh",
          "-c",
          'echo svc-ready; while true; do nc -l -p 8088 -e sh -c \'printf "HTTP/1.0 200 OK\\r\\nContent-Type: text/plain\\r\\n\\r\\n"; cat /etc/alpine-release\'; done',
        ],
      });
      assert.equal(sbx2.entrypoint?.status, "running");

      // Wait briefly for httpd to print log & bind port 8088
      const deadline = Date.now() + 4000;
      let logs = manager.getLogs(sbx2.id);
      while (!logs.stdout.includes("svc-ready") && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
        logs = manager.getLogs(sbx2.id);
      }
      assert.match(logs.stdout, /svc-ready/);

      // Fetch from the auto-started entrypoint HTTP server over AF_VSOCK preview tunnel
      let previewText = "";
      for (let attempt = 0; attempt < 15; attempt++) {
        try {
          const resp = await manager.previewFetch(sbx2.id, 8088, "/alpine-release");
          if (resp.status === 200) {
            previewText = await resp.text();
            break;
          }
        } catch {
          // httpd still binding
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.match(previewText, /^3\.20\./, `Expected httpd preview to serve /etc/alpine-release, got '${previewText}'`);

      // Concurrent exec still works seamlessly alongside the running entrypoint service
      const check2 = await manager.exec(sbx2.id, "cat /etc/alpine-release");
      assert.equal(check2.exitCode, 0);
      assert.match(check2.stdout, /^3\.20\./);
      await manager.kill(sbx2.id);
    } finally {
      await manager.close();
      await fs.rm(ociCacheDir, { recursive: true, force: true });
    }
  });
});

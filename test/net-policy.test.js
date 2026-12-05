import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  composeNetBackends,
  createGuardedInternetBackend,
  evaluateHostnamePolicy,
  isAllowedEgressIp,
  SwitchableNetBackend,
} from "../src/index.js";

describe("Security: NIC-level Internet NetBackend Policy & SSRF Guard", () => {
  it("blocks internal hostnames, private IPs, and metadata IPs while allowing public domains and TUN fake-IP with valid dnsName", () => {
    assert.equal(evaluateHostnamePolicy("example.com").allowed, true);
    assert.equal(evaluateHostnamePolicy("pypi.org", { allowlist: ["pypi.org"] }).allowed, true);
    assert.equal(evaluateHostnamePolicy("files.pypi.org", { allowlist: ["*.pypi.org"] }).allowed, true);
    assert.equal(evaluateHostnamePolicy("evil.com", { allowlist: ["pypi.org"] }).allowed, false);
    assert.equal(evaluateHostnamePolicy("bad.example.com", { denylist: ["example.com"] }).allowed, false);

    assert.equal(evaluateHostnamePolicy("localhost").allowed, false);
    assert.equal(evaluateHostnamePolicy("metadata.google.internal").allowed, false);
    assert.equal(evaluateHostnamePolicy("kubernetes.default.svc.cluster.local").allowed, false);
    assert.equal(evaluateHostnamePolicy("169.254.169.254").allowed, false);
    assert.equal(evaluateHostnamePolicy("127.0.0.1").allowed, false);
    assert.equal(evaluateHostnamePolicy("10.0.0.1").allowed, false);

    assert.equal(isAllowedEgressIp("93.184.216.34"), true);
    assert.equal(isAllowedEgressIp("169.254.169.254"), false);
    assert.equal(isAllowedEgressIp("127.0.0.1"), false);
    assert.equal(isAllowedEgressIp("10.0.0.5"), false);
    assert.equal(isAllowedEgressIp("192.168.1.1"), false);
    assert.equal(isAllowedEgressIp("100.100.100.200"), false);

    // 198.18.0.0/15 allowed ONLY when resolved from a validated public dnsName (host TUN fake-IP)
    assert.equal(isAllowedEgressIp("198.18.0.42"), false);
    assert.equal(isAllowedEgressIp("198.18.0.42", { dnsName: "localhost" }), false);
    assert.equal(isAllowedEgressIp("198.18.0.42", { dnsName: "example.com" }), true);
  });

  it("filters private IPs in DNS lookup, refuses direct SSRF connects, and composes cleanly with SandboxMesh", async () => {
    const connected = [];
    const fakeInner = {
      async lookup(name) {
        if (name === "rebind.test") return ["169.254.169.254", "127.0.0.1"];
        if (name === "mixed.test") return ["10.0.0.1", "93.184.216.34"];
        if (name === "fakeip.example.com") return ["198.18.0.99"];
        return ["93.184.216.34"];
      },
      connect(dest, ev) {
        connected.push(dest);
        queueMicrotask(() => ev.onConnect());
        return { write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 };
      },
      close() {},
    };

    const auditLog = [];
    const guarded = createGuardedInternetBackend({
      inner: fakeInner,
      sandboxId: "sbx_test",
      auditLog,
    });

    // Private-only DNS rebinding rejected
    await assert.rejects(() => guarded.lookup("rebind.test"), /No permitted public IPs/);
    // Mixed DNS keeps only public IP
    assert.deepEqual(await guarded.lookup("mixed.test"), ["93.184.216.34"]);
    // TUN fake-IP allowed when resolved for valid public domain
    assert.deepEqual(await guarded.lookup("fakeip.example.com"), ["198.18.0.99"]);

    // Direct metadata IP connect must be refused
    const ssrfErr = await new Promise((resolve) => {
      guarded.connect(
        { host: "169.254.169.254", port: 80 },
        { onConnect: () => resolve(null), onData() {}, onEnd() {}, onDrain() {}, onClose: resolve }
      );
    });
    assert.ok(ssrfErr instanceof Error);
    assert.equal(connected.length, 0);

    // Public IP connect succeeds
    const okErr = await new Promise((resolve) => {
      guarded.connect(
        { host: "93.184.216.34", port: 443 },
        { onConnect: () => resolve("connected"), onData() {}, onEnd() {}, onDrain() {}, onClose: resolve }
      );
    });
    assert.equal(okErr, "connected");
    assert.equal(connected.length, 1);

    // Compose with fake mesh backend
    const meshCalls = [];
    const fakeMesh = {
      async lookup(name) {
        return name === "api.mesh" ? ["10.88.0.2"] : [];
      },
      connect(dest, ev) {
        meshCalls.push(dest);
        queueMicrotask(() => ev.onConnect());
        return { write() {}, end() {}, destroy() {}, pause() {}, resume() {}, buffered: 0 };
      },
      close() {},
    };

    const composed = composeNetBackends({ meshBackend: fakeMesh, internetBackend: guarded });
    assert.deepEqual(await composed.lookup("api.mesh"), ["10.88.0.2"]);
    assert.deepEqual(await composed.lookup("example.com"), ["93.184.216.34"]);

    await new Promise((resolve) => {
      composed.connect(
        { host: "10.88.0.2", port: 9000 },
        { onConnect: () => resolve("ok"), onData() {}, onEnd() {}, onDrain() {}, onClose: resolve }
      );
    });
    assert.equal(meshCalls.length, 1);

    // SwitchableNetBackend starts isolated and binds dynamically
    const sw = new SwitchableNetBackend(null);
    await assert.rejects(() => sw.lookup("example.com"), /Network disabled/);
    sw.setTarget(composed);
    assert.deepEqual(await sw.lookup("api.mesh"), ["10.88.0.2"]);
    sw.close();
  });
});

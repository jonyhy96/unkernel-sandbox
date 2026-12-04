import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PolicyDeniedError, SandboxMesh } from "../src/index.js";

describe("Security: SandboxMesh (Zero-Trust Virtual TCP Mesh)", () => {
  it("resolves peers inside same (tenantId, networkId) and blocks cross-tenant / cross-network / unauthorized ports", () => {
    const mesh = new SandboxMesh();

    const fakeVm = { connect: async () => ({}) };
    const a = mesh.allocatePeer({
      sandboxId: "sbx_a",
      tenantId: "tenant-1",
      networkId: "net-alpha",
      hostname: "api",
      allowedPorts: [9000],
    });
    mesh.attachVm("sbx_a", fakeVm);

    const b = mesh.allocatePeer({
      sandboxId: "sbx_b",
      tenantId: "tenant-1",
      networkId: "net-alpha",
      hostname: "worker",
    });
    mesh.attachVm("sbx_b", fakeVm);

    const otherNet = mesh.allocatePeer({
      sandboxId: "sbx_c",
      tenantId: "tenant-1",
      networkId: "net-beta",
      hostname: "db",
    });
    mesh.attachVm("sbx_c", fakeVm);

    const otherTenant = mesh.allocatePeer({
      sandboxId: "sbx_d",
      tenantId: "tenant-2",
      networkId: "net-alpha",
      hostname: "api",
    });
    mesh.attachVm("sbx_d", fakeVm);

    // Same tenant & network: resolves both short name and .mesh FQDN
    assert.deepEqual(
      mesh.resolveName({ tenantId: "tenant-1", networkId: "net-alpha" }, "api.mesh"),
      [a.peer.ip]
    );
    assert.deepEqual(
      mesh.resolveName({ tenantId: "tenant-1", networkId: "net-alpha" }, "api"),
      [a.peer.ip]
    );

    // Cross-network DNS returns empty
    assert.deepEqual(
      mesh.resolveName({ tenantId: "tenant-1", networkId: "net-alpha" }, "db.mesh"),
      []
    );

    // Same network + allowed port -> allow
    const ok = mesh.authorizeConnect(
      { sandboxId: "sbx_b", tenantId: "tenant-1", networkId: "net-alpha" },
      a.peer.ip,
      9000
    );
    assert.equal(ok.allowed, true);

    // Same network + disallowed port -> deny
    const badPort = mesh.authorizeConnect(
      { sandboxId: "sbx_b", tenantId: "tenant-1", networkId: "net-alpha" },
      a.peer.ip,
      22
    );
    assert.equal(badPort.allowed, false);
    assert.equal(badPort.reason, "PORT_NOT_ALLOWED");

    // Cross-network direct IP connection -> deny
    const crossNet = mesh.authorizeConnect(
      { sandboxId: "sbx_c", tenantId: "tenant-1", networkId: "net-beta" },
      a.peer.ip,
      9000
    );
    assert.equal(crossNet.allowed, false);
    assert.equal(crossNet.reason, "CROSS_NETWORK_DENIED");

    // Cross-tenant direct IP connection -> deny
    const crossTenant = mesh.authorizeConnect(
      { sandboxId: "sbx_d", tenantId: "tenant-2", networkId: "net-alpha" },
      a.peer.ip,
      9000
    );
    assert.equal(crossTenant.allowed, false);
    assert.equal(crossTenant.reason, "CROSS_NETWORK_DENIED");

    // Duplicate hostname in same (tenantId, networkId) rejected
    assert.throws(
      () =>
        mesh.allocatePeer({
          sandboxId: "sbx_dup",
          tenantId: "tenant-1",
          networkId: "net-alpha",
          hostname: "api",
        }),
      PolicyDeniedError
    );

    // Release cleans up peer & DNS
    mesh.releasePeer("sbx_a");
    assert.deepEqual(
      mesh.resolveName({ tenantId: "tenant-1", networkId: "net-alpha" }, "api.mesh"),
      []
    );
    assert.equal(otherNet.peer.networkId, "net-beta");
    assert.equal(otherTenant.peer.tenantId, "tenant-2");
    assert.equal(b.peer.hostname, "worker");
  });
});

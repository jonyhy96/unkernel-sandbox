import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ExecutionTimeoutError,
  InMemoryS3Client,
  MockBackend,
  PolicyDeniedError,
  QuotaExceededError,
  S3VirtualFs,
  SandboxManager,
  SnapshotStore,
} from "../src/index.js";

describe("Core: SandboxManager lifecycle, WarmPool, Snapshots, S3 mounts", () => {
  it("runs commands, reads/writes files, and restores state across pause/resume snapshots", async () => {
    const manager = new SandboxManager({ backend: new MockBackend() });
    try {
      await manager.warmPool.prewarm({ distro: "alpine", memoryMiB: 128, cpus: 1 }, 2);

      const sbx = await manager.create({ image: "alpine", memoryMiB: 128, cpus: 1 });
      assert.equal(sbx.status, "running");
      assert.equal(sbx.fromWarmPool, true);

      const uname = await manager.exec(sbx.id, "uname -a");
      assert.equal(uname.exitCode, 0);
      assert.match(uname.stdout, /Linux unkernel/);

      await manager.writeFile(sbx.id, "/workspace/note.txt", "persisted across snapshot");
      assert.equal(await manager.readFile(sbx.id, "/workspace/note.txt"), "persisted across snapshot");

      // Pause -> snapshot saved & VM released
      const paused = await manager.pause(sbx.id);
      assert.equal(paused.status, "paused");
      assert.ok(paused.snapshotId);

      // Resume -> restores workspace file
      const resumed = await manager.resume(sbx.id);
      assert.equal(resumed.status, "running");
      assert.equal(await manager.readFile(sbx.id, "/workspace/note.txt"), "persisted across snapshot");

      await manager.kill(sbx.id);
      assert.equal(manager.list().length, 0);
    } finally {
      await manager.close();
    }
  });

  it("mounts S3VirtualFs at /mnt/s3 and enforces execution timeouts & quotas", async () => {
    const manager = new SandboxManager({ backend: new MockBackend(), maxSandboxes: 1 });
    try {
      const s3fs = new S3VirtualFs({
        bucket: "datasets",
        prefix: "t1",
        readOnly: true,
        client: new InMemoryS3Client({ "datasets/t1/hello.csv": "id,val\n1,42\n" }),
      });

      const sbx = await manager.create({ mounts: { "/mnt/s3": s3fs } });

      // Quota enforcement
      await assert.rejects(() => manager.create({ image: "alpine" }), QuotaExceededError);

      // Read S3-mounted file from inside sandbox shell
      const cat = await manager.exec(sbx.id, "cat /mnt/s3/hello.csv");
      assert.equal(cat.exitCode, 0);
      assert.equal(cat.stdout, "id,val\n1,42\n");

      // Execution timeout enforcement
      await assert.rejects(
        () => manager.exec(sbx.id, "sleep 1", { timeoutMs: 40 }),
        ExecutionTimeoutError
      );
    } finally {
      await manager.close();
    }
  });

  it("blocks forged hostPath mounts and enforces disk-backed SnapshotStore quotas", async () => {
    const snapDir = await fs.mkdtemp(path.join(os.tmpdir(), "usbx-snap-"));
    const snapshots = new SnapshotStore({ dir: snapDir, maxTotalBytes: 600 });
    const manager = new SandboxManager({ backend: new MockBackend(), snapshots });
    try {
      // Direct forged hostPath object without MountGuard symbol is rejected
      await assert.rejects(
        () => manager.create({ mounts: { "/mnt/etc": { hostPath: "/etc" } } }),
        PolicyDeniedError
      );

      const sbx = await manager.create({ id: "sbx_fixed_1", image: "alpine" });
      // Duplicate ID must be rejected instead of overwriting existing VM
      await assert.rejects(
        () => manager.create({ id: "sbx_fixed_1", image: "alpine" }),
        /INVALID_SANDBOX_STATE|already|non-existent/
      );
      // Out-of-bounds memory/cpus/ttlMs rejected
      await assert.rejects(() => manager.create({ memoryMiB: 65536 }), QuotaExceededError);
      await assert.rejects(() => manager.create({ cpus: 64 }), QuotaExceededError);
      await assert.rejects(() => manager.create({ ttlMs: 0 }), QuotaExceededError);
      await manager.writeFile(sbx.id, "small.txt", "ok");
      const paused = await manager.pause(sbx.id);
      assert.equal(snapshots.stats().storage, "disk");

      // Snapshot file exists on disk and is deleted on kill
      const filesBefore = await fs.readdir(snapDir);
      assert.equal(filesBefore.length, 1);

      const resumed = await manager.resume(sbx.id);
      assert.equal(resumed.status, "running");
      assert.equal(await manager.readFile(sbx.id, "small.txt"), "ok");

      // Quota exceeded when snapshot exceeds maxTotalBytes (256 bytes)
      await manager.writeFile(sbx.id, "big.txt", "x".repeat(400));
      await assert.rejects(() => manager.pause(sbx.id), QuotaExceededError);

      await manager.kill(sbx.id);
      const filesAfter = await fs.readdir(snapDir);
      assert.equal(filesAfter.length, 0);
      assert.ok(paused.snapshotId);
    } finally {
      await manager.close();
      await fs.rm(snapDir, { recursive: true, force: true });
    }
  });
});

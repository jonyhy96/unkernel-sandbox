import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  detectJspiSupport,
  SandboxManager,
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
  it("boots real Linux 7.x aarch64 kernel, mounts 9p /mnt/s3 read-only, runs shell, and pauses/resumes via snapshot", async () => {
    const manager = new SandboxManager({
      backend: new UnkernelBackend({ defaultDistro: "base", defaultMemoryMiB: 128 }),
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

      const resumed = await manager.resume(sbx.id);
      assert.equal(resumed.status, "running");
      assert.equal(await manager.readFile(sbx.id, "state.txt"), "survived-snapshot\n");

      await manager.kill(sbx.id);
    } finally {
      await manager.close();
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
});

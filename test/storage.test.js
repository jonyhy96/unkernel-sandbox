import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  InMemoryS3Client,
  MountGuard,
  PolicyDeniedError,
  S3VirtualFs,
} from "../src/index.js";

describe("Storage: MountGuard (Host S3 FUSE CSI protection)", () => {
  it("confines tenant paths and blocks traversal & symlink escapes", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "usbx-mount-"));
    try {
      const tenantA = path.join(root, "tenant-a");
      const tenantB = path.join(root, "tenant-b");
      const subA = path.join(tenantA, "datasets");
      await fs.mkdir(subA, { recursive: true });
      await fs.mkdir(tenantB, { recursive: true });
      await fs.writeFile(path.join(tenantB, "secret.txt"), "top-secret");

      // Create a malicious symlink inside tenant-a pointing to tenant-b
      const evilLink = path.join(tenantA, "escape-link");
      await fs.symlink(tenantB, evilLink);

      const guard = new MountGuard({ baseDir: root, readOnly: true });

      const valid = await guard.resolveTenantPath("tenant-a", "datasets");
      assert.equal(valid.readOnly, true);
      assert.equal(valid.tenantId, "tenant-a");
      assert.ok(valid.hostPath.endsWith(path.join("tenant-a", "datasets")));

      // Path traversal blocked
      await assert.rejects(
        () => guard.resolveTenantPath("tenant-a", "../tenant-b"),
        PolicyDeniedError
      );

      // Symlink escape blocked
      await assert.rejects(
        () => guard.resolveTenantPath("tenant-a", "escape-link"),
        PolicyDeniedError
      );

      // Malicious tenantId blocked
      await assert.rejects(
        () => guard.resolveTenantPath("../etc", ""),
        PolicyDeniedError
      );

      // Read-only server explicitly rejects readOnly: false with 403 PolicyDeniedError
      await assert.rejects(
        () => guard.resolveTenantPath("tenant-a", "datasets", { readOnly: false }),
        (err) => err instanceof PolicyDeniedError && err.statusCode === 403 && /--s3-fuse-rw/.test(err.message)
      );

      // Missing subpath on non-autoCreate server returns clear 404 MOUNT_PATH_NOT_FOUND
      await assert.rejects(
        () => guard.resolveTenantPath("tenant-a", "does-not-exist"),
        (err) => err.code === "MOUNT_PATH_NOT_FOUND" && err.statusCode === 404
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("supports read-write mode (--s3-fuse-rw) with safe tenant subdir auto-creation and per-mount readOnly override", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "usbx-mount-rw-"));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "usbx-mount-outside-"));
    try {
      const rwGuard = new MountGuard({ baseDir: root, readOnly: false, autoCreate: true });

      // Automatically creates missing <baseDir>/team-a/runs/2026
      const created = await rwGuard.resolveTenantPath("team-a", "runs/2026");
      assert.equal(created.readOnly, false);
      assert.ok(created.hostPath.endsWith(path.join("team-a", "runs", "2026")));
      const stat = await fs.stat(created.hostPath);
      assert.equal(stat.isDirectory(), true);

      // Caller can opt into read-only for a specific mount on an RW server
      const roOverride = await rwGuard.resolveTenantPath("team-a", "runs/2026", { readOnly: true });
      assert.equal(roOverride.readOnly, true);

      // Symlink escape is STILL blocked during autoCreate traversal
      await fs.symlink(outside, path.join(root, "team-a", "evil-link"));
      await assert.rejects(
        () => rwGuard.resolveTenantPath("team-a", "evil-link/nested"),
        PolicyDeniedError
      );
      // Confirm nothing was created inside `outside`
      assert.deepEqual(await fs.readdir(outside), []);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});

describe("Storage: S3VirtualFs (Pure-userspace S3 bridge)", () => {
  it("supports tenant prefixing, LRU caching, read-only enforcement, and directory listing", async () => {
    const client = new InMemoryS3Client({
      "my-bucket/tenants/acme/docs/readme.txt": "hello s3",
      "my-bucket/tenants/acme/data/sales.csv": "a,b\n1,2\n",
      "my-bucket/tenants/other/secret.txt": "forbidden",
    });

    const roFs = new S3VirtualFs({
      bucket: "my-bucket",
      prefix: "tenants/acme",
      readOnly: true,
      client,
    });

    const first = await roFs.readFile("docs/readme.txt");
    assert.equal(first, "hello s3");
    assert.equal(roFs.stats.cacheMisses, 1);
    assert.equal(roFs.stats.cacheHits, 0);

    // Second read hits LRU cache
    const second = await roFs.readFile("docs/readme.txt");
    assert.equal(second, "hello s3");
    assert.equal(roFs.stats.cacheHits, 1);

    // Directory listing confined to tenant prefix
    const entries = await roFs.listDir("");
    assert.deepEqual(entries, [
      { name: "data", type: "directory" },
      { name: "docs", type: "directory" },
    ]);

    // Write blocked in read-only mode
    await assert.rejects(() => roFs.writeFile("docs/new.txt", "nope"), PolicyDeniedError);

    // Writable S3VirtualFs persists back to S3 client
    const rwFs = new S3VirtualFs({
      bucket: "my-bucket",
      prefix: "tenants/acme",
      readOnly: false,
      client,
    });
    await rwFs.writeFile("outputs/report.md", "# Done");
    assert.equal(await client.getObject("my-bucket", "tenants/acme/outputs/report.md"), "# Done");
  });
});

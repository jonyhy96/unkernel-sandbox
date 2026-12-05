import fs from "node:fs/promises";
import path from "node:path";
import { PolicyDeniedError, SandboxError } from "../core/errors.js";

/** Non-serializable symbol proving a hostPath mount passed MountGuard validation. */
export const MOUNT_GUARD_APPROVED = Symbol("unkernel.mountGuardApproved");

/**
 * Protects host-side S3 FUSE CSI mount roots (e.g. /mnt/s3-csi/<tenantId>/...)
 * before exposing a subdirectory into unkernel via 9p mount.
 * Blocks path traversal (`..`), cross-tenant access, and symlink escapes.
 */
export class MountGuard {
  /**
   * @param {object} options
   * @param {string} options.baseDir - Host root where S3 FUSE CSI is mounted
   * @param {boolean} [options.readOnly] - Force read-only mounts (default: true)
   * @param {boolean} [options.autoCreate] - Automatically create missing `<baseDir>/<tenantId>/<subpath>` directories safely (default: `!readOnly`)
   */
  constructor(options) {
    if (!options?.baseDir) {
      throw new Error("MountGuard requires options.baseDir");
    }
    this.baseDir = path.resolve(options.baseDir);
    this.readOnly = options.readOnly ?? true;
    this.autoCreate = options.autoCreate ?? !this.readOnly;
  }

  async _ensureSafeSubdirs(baseReal, tenantRoot, subSegments) {
    // 1. Ensure tenantRoot exists without traversing a symlink outside baseReal
    await this._ensureSingleDir(tenantRoot, baseReal, "Tenant root");
    const tenantReal = await fs.realpath(tenantRoot);
    if (tenantReal !== baseReal && !tenantReal.startsWith(`${baseReal}${path.sep}`)) {
      throw new PolicyDeniedError("Tenant root escapes base directory");
    }

    // 2. Walk each subpath segment strictly inside tenantReal
    let cur = tenantReal;
    for (const seg of subSegments) {
      cur = path.join(cur, seg);
      await this._ensureSingleDir(cur, tenantReal, `Subpath segment '${seg}'`);
    }
    return tenantReal;
  }

  async _ensureSingleDir(dirPath, boundaryReal, label) {
    try {
      const st = await fs.lstat(dirPath);
      if (st.isSymbolicLink()) {
        const resolved = await fs.realpath(dirPath);
        if (resolved !== boundaryReal && !resolved.startsWith(`${boundaryReal}${path.sep}`)) {
          throw new PolicyDeniedError(`Symlink escape blocked: ${label} resolves outside tenant root`);
        }
      } else if (!st.isDirectory()) {
        throw new PolicyDeniedError(`${label} exists and is not a directory`);
      }
    } catch (err) {
      if (err instanceof PolicyDeniedError) throw err;
      if (err?.code === "ENOENT") {
        try {
          await fs.mkdir(dirPath, { recursive: false });
        } catch (mkErr) {
          if (mkErr?.code !== "EEXIST") throw mkErr;
        }
      } else {
        throw err;
      }
    }
  }

  /**
   * Resolve a requested relative subpath confined strictly within `<baseDir>/<tenantId>`.
   *
   * @param {string} tenantId
   * @param {string} [requestedSubpath]
   * @param {object} [opts]
   * @param {boolean} [opts.readOnly] - Optional per-mount read-only override (cannot escalate RO server to RW)
   */
  async resolveTenantPath(tenantId, requestedSubpath = "", opts = {}) {
    if (!tenantId || tenantId === "." || tenantId === ".." || !/^[a-zA-Z0-9._-]+$/.test(tenantId)) {
      throw new PolicyDeniedError(`Invalid tenantId '${tenantId}'`, { tenantId });
    }

    const rawSub = String(requestedSubpath || "");
    if (rawSub.includes("\0")) {
      throw new PolicyDeniedError("Invalid null byte in mount subpath");
    }
    const cleanSub = rawSub.replace(/^\/+/, "");
    const rawSegments = cleanSub.split(/[\\/]+/).filter(Boolean);
    if (rawSegments.some((seg) => seg === "." || seg === "..")) {
      throw new PolicyDeniedError(
        `Path traversal blocked: '${requestedSubpath}' escapes tenant '${tenantId}'`,
        { tenantId, requestedSubpath }
      );
    }

    const baseReal = await fs.realpath(this.baseDir);
    const tenantRoot = path.resolve(baseReal, tenantId);
    if (tenantRoot !== baseReal && !tenantRoot.startsWith(`${baseReal}${path.sep}`)) {
      throw new PolicyDeniedError("Tenant root escapes base directory");
    }

    const candidate = path.resolve(tenantRoot, rawSegments.join(path.sep));
    if (candidate !== tenantRoot && !candidate.startsWith(`${tenantRoot}${path.sep}`)) {
      throw new PolicyDeniedError(
        `Path traversal blocked: '${requestedSubpath}' escapes tenant '${tenantId}'`,
        { tenantId, requestedSubpath }
      );
    }

    // Fail fast with 403 when caller explicitly requests writable mount on a read-only server
    if (this.readOnly && opts.readOnly === false) {
      throw new PolicyDeniedError(
        "Writable mounts are disabled on this server (start with --s3-fuse-rw or set S3_FUSE_RW=true, or request readOnly: true)",
        { tenantId, requestedSubpath }
      );
    }

    if (this.autoCreate) {
      await this._ensureSafeSubdirs(baseReal, tenantRoot, rawSegments);
    }

    // Verify canonical realpath to catch symlink escapes pointing outside tenantRoot
    let tenantReal;
    let targetReal;
    try {
      tenantReal = await fs.realpath(tenantRoot);
      targetReal = await fs.realpath(candidate);
    } catch (err) {
      if (err?.code === "ENOENT") {
        throw new SandboxError(
          `Mount subpath '${requestedSubpath || "/"}' does not exist for tenant '${tenantId}' (enable --s3-fuse-rw to auto-create tenant directories)`,
          "MOUNT_PATH_NOT_FOUND",
          404,
          { tenantId, requestedSubpath }
        );
      }
      throw err;
    }
    if (targetReal !== tenantReal && !targetReal.startsWith(`${tenantReal}${path.sep}`)) {
      throw new PolicyDeniedError(
        `Symlink escape blocked: '${requestedSubpath}' resolves outside tenant root`,
        { tenantId, requestedSubpath }
      );
    }

    const effectiveReadOnly = this.readOnly ? true : opts.readOnly === true;

    return {
      hostPath: targetReal,
      readOnly: effectiveReadOnly,
      tenantId,
      [MOUNT_GUARD_APPROVED]: true,
    };
  }
}

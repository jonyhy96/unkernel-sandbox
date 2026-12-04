import fs from "node:fs/promises";
import path from "node:path";
import { PolicyDeniedError } from "../core/errors.js";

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
   * @param {boolean} [options.readOnly]
   */
  constructor(options) {
    if (!options?.baseDir) {
      throw new Error("MountGuard requires options.baseDir");
    }
    this.baseDir = path.resolve(options.baseDir);
    this.readOnly = options.readOnly ?? true;
  }

  /**
   * Resolve a requested relative subpath confined strictly within `<baseDir>/<tenantId>`.
   */
  async resolveTenantPath(tenantId, requestedSubpath = "") {
    if (!tenantId || !/^[a-zA-Z0-9._-]+$/.test(tenantId)) {
      throw new PolicyDeniedError(`Invalid tenantId '${tenantId}'`, { tenantId });
    }

    const baseReal = await fs.realpath(this.baseDir);
    const tenantRoot = path.resolve(baseReal, tenantId);
    if (tenantRoot !== baseReal && !tenantRoot.startsWith(`${baseReal}${path.sep}`)) {
      throw new PolicyDeniedError("Tenant root escapes base directory");
    }

    const cleanSub = String(requestedSubpath || "").replace(/^\/+/, "");
    const candidate = path.resolve(tenantRoot, cleanSub);

    if (candidate !== tenantRoot && !candidate.startsWith(`${tenantRoot}${path.sep}`)) {
      throw new PolicyDeniedError(
        `Path traversal blocked: '${requestedSubpath}' escapes tenant '${tenantId}'`,
        { tenantId, requestedSubpath }
      );
    }

    // Verify canonical realpath to catch symlink escapes pointing outside tenantRoot
    const tenantReal = await fs.realpath(tenantRoot);
    const targetReal = await fs.realpath(candidate);
    if (targetReal !== tenantReal && !targetReal.startsWith(`${tenantReal}${path.sep}`)) {
      throw new PolicyDeniedError(
        `Symlink escape blocked: '${requestedSubpath}' resolves outside tenant root`,
        { tenantId, requestedSubpath }
      );
    }

    return {
      hostPath: targetReal,
      readOnly: this.readOnly,
      tenantId,
      [MOUNT_GUARD_APPROVED]: true,
    };
  }
}

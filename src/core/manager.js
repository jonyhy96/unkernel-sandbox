import { randomUUID } from "node:crypto";
import {
  PolicyDeniedError,
  QuotaExceededError,
  SandboxNotFoundError,
  SandboxStateError,
} from "./errors.js";
import { SnapshotStore, WarmPool } from "./pool.js";
import { normalizeNetworkSpec, SandboxMesh } from "../security/mesh.js";
import { composeNetBackends } from "../security/net-policy.js";
import { MOUNT_GUARD_APPROVED } from "../storage/mount-guard.js";

/**
 * Manages the full lifecycle of unkernel-based sandboxes:
 * create / exec / files / pause (snapshot) / resume / preview (vsock) / kill / TTL reaper.
 */
export class SandboxManager {
  /**
   * @param {object} options
   * @param {object} options.backend - UnkernelBackend or MockBackend
   * @param {number} [options.maxSandboxes]
   * @param {number} [options.defaultTtlMs]
   * @param {number} [options.defaultMemoryMiB]
   * @param {number} [options.defaultCpus]
   * @param {number} [options.reaperIntervalMs]
   * @param {object} [options.mountGuard]
   * @param {object} [options.egressBroker]
   * @param {object} [options.llmProxy]
   */
  constructor(options) {
    this.backend = options.backend;
    this.maxSandboxes = options.maxSandboxes ?? 128;
    this.defaultTtlMs = options.defaultTtlMs ?? 30 * 60 * 1000;
    this.maxTtlMs = options.maxTtlMs ?? 24 * 60 * 60 * 1000;
    this.defaultMemoryMiB = options.defaultMemoryMiB ?? 128;
    this.minMemoryMiB = options.minMemoryMiB ?? 48;
    this.maxMemoryMiB = options.maxMemoryMiB ?? 2048;
    this.defaultCpus = options.defaultCpus ?? 1;
    this.maxCpus = options.maxCpus ?? 8;
    this.mountGuard = options.mountGuard || null;
    this.defaultMounts = options.defaultMounts || null;
    this.egressBroker = options.egressBroker || null;
    this.llmProxy = options.llmProxy || null;
    this.mesh = options.mesh || new SandboxMesh();
    this.defaultInternet =
      options.defaultInternet !== undefined ? Boolean(options.defaultInternet) : true;

    this.snapshots = options.snapshots || new SnapshotStore();
    this.warmPool = options.warmPool || new WarmPool(this.backend);

    /** @type {Map<string, object>} */
    this._sandboxes = new Map();

    const reaperMs = options.reaperIntervalMs ?? 15_000;
    this._reaper = setInterval(() => {
      this.reapExpired().catch(() => {});
    }, reaperMs);
    if (typeof this._reaper.unref === "function") {
      this._reaper.unref();
    }
  }

  /**
   * Create and boot a new sandbox session.
   * Aligns with OpenSandbox lifecycle semantics.
   */
  async create(spec = {}) {
    const activeCount = Array.from(this._sandboxes.values()).filter(
      (s) => s.status === "running"
    ).length;
    if (activeCount >= this.maxSandboxes) {
      throw new QuotaExceededError(
        `Maximum active sandboxes (${this.maxSandboxes}) reached`,
        { activeCount, maxSandboxes: this.maxSandboxes }
      );
    }

    const id = spec.id || `sbx_${randomUUID().slice(0, 12)}`;
    if (this._sandboxes.has(id)) {
      throw new SandboxStateError(id, this._sandboxes.get(id).status, ["non-existent"]);
    }

    const tenantId = spec.tenantId || "default";
    const distro = spec.image || spec.distro || "alpine";
    const memoryMiB = spec.memoryMiB ?? this.defaultMemoryMiB;
    const cpus = spec.cpus ?? this.defaultCpus;
    const ttlMs = spec.ttlMs ?? this.defaultTtlMs;

    if (!Number.isFinite(memoryMiB) || memoryMiB < this.minMemoryMiB || memoryMiB > this.maxMemoryMiB) {
      throw new QuotaExceededError(
        `memoryMiB (${memoryMiB}) must be between ${this.minMemoryMiB} and ${this.maxMemoryMiB}`,
        { memoryMiB, minMemoryMiB: this.minMemoryMiB, maxMemoryMiB: this.maxMemoryMiB }
      );
    }
    if (!Number.isInteger(cpus) || cpus < 1 || cpus > this.maxCpus) {
      throw new QuotaExceededError(
        `cpus (${cpus}) must be an integer between 1 and ${this.maxCpus}`,
        { cpus, maxCpus: this.maxCpus }
      );
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > this.maxTtlMs) {
      throw new QuotaExceededError(
        `ttlMs (${ttlMs}) must be between 1 and ${this.maxTtlMs}`,
        { ttlMs, maxTtlMs: this.maxTtlMs }
      );
    }

    // Resolve and isolate 9p mounts (host S3 FUSE CSI or virtual S3 VFS)
    const resolvedMounts = this.defaultMounts ? { ...this.defaultMounts } : {};
    if (spec.mounts) {
      for (const [guestPath, mountSpec] of Object.entries(spec.mounts)) {
        if (typeof mountSpec === "string") {
          if (!this.mountGuard) {
            throw new PolicyDeniedError(
              "Host directory mounts are disabled (no MountGuard configured)",
              { guestPath }
            );
          }
          resolvedMounts[guestPath] = await this.mountGuard.resolveTenantPath(
            tenantId,
            mountSpec
          );
        } else if (
          mountSpec &&
          typeof mountSpec === "object" &&
          typeof mountSpec.subpath === "string" &&
          !("hostPath" in mountSpec)
        ) {
          if (!this.mountGuard) {
            throw new PolicyDeniedError(
              "Host directory mounts are disabled (no MountGuard configured)",
              { guestPath }
            );
          }
          resolvedMounts[guestPath] = await this.mountGuard.resolveTenantPath(
            tenantId,
            mountSpec.subpath,
            { readOnly: mountSpec.readOnly }
          );
        } else if (mountSpec && typeof mountSpec === "object" && "hostPath" in mountSpec) {
          if (mountSpec[MOUNT_GUARD_APPROVED] !== true) {
            throw new PolicyDeniedError(
              "Unverified hostPath mount rejected; host mounts must pass through MountGuard",
              { guestPath }
            );
          }
          resolvedMounts[guestPath] = mountSpec;
        } else {
          resolvedMounts[guestPath] = mountSpec;
        }
      }
    }

    let restoreSnapshot = undefined;
    if (spec.snapshotId) {
      const snap = await this.snapshots.get(spec.snapshotId);
      if (!snap) {
        throw new SandboxNotFoundError(spec.snapshotId);
      }
      restoreSnapshot = snap;
    }

    const internet = spec.internet !== undefined ? Boolean(spec.internet) : this.defaultInternet;
    const networkSpec = normalizeNetworkSpec(spec.network, id);
    let meshAllocation = null;
    if (networkSpec) {
      meshAllocation = this.mesh.allocatePeer({
        sandboxId: id,
        tenantId,
        networkId: networkSpec.id,
        hostname: networkSpec.hostname,
        allowedPorts: networkSpec.allowedPorts,
      });
    }

    let netBackend = null;
    try {
      netBackend = await this._buildNetBackend({
        sandboxId: id,
        internet,
        egressPolicy: spec.egressPolicy || null,
        meshBackend: meshAllocation?.netBackend || null,
      });
    } catch (err) {
      if (meshAllocation) this.mesh.releasePeer(id);
      throw err;
    }

    let vm;
    let fromPool;
    try {
      const acquired = await this.warmPool.acquire({
        id,
        distro,
        memoryMiB,
        cpus,
        mounts: resolvedMounts,
        net: netBackend || undefined,
        restore: restoreSnapshot,
      });
      vm = acquired.vm;
      fromPool = acquired.fromPool;
    } catch (err) {
      netBackend?.close?.();
      if (meshAllocation) this.mesh.releasePeer(id);
      throw err;
    }
    vm.id = id;
    if (meshAllocation) {
      this.mesh.attachVm(id, vm);
    }

    const now = Date.now();
    const record = {
      id,
      tenantId,
      distro:
        typeof distro === "string" ? distro : distro?.oci || distro?.name || "custom",
      backend: vm.backend,
      status: "running",
      memoryMiB,
      cpus,
      bootTimeMs: vm.bootTimeMs,
      fromWarmPool: fromPool,
      mounts: Object.keys(resolvedMounts),
      internet,
      network: meshAllocation ? meshAllocation.peer : null,
      egressPolicy: spec.egressPolicy || null,
      metadata: spec.metadata || {},
      createdAt: new Date(now).toISOString(),
      lastActiveAt: now,
      expiresAt: ttlMs > 0 ? now + ttlMs : null,
      snapshotId: null,
      _vm: vm,
      _mountsObj: resolvedMounts,
      _meshNetBackend: meshAllocation ? meshAllocation.netBackend : null,
      _netBackend: netBackend,
      _activePtys: new Set(),
    };

    this._sandboxes.set(id, record);
    return this._publicView(record);
  }

  async _buildNetBackend({ sandboxId, internet, egressPolicy, meshBackend }) {
    let internetBackend = null;
    if (internet && typeof this.backend.createInternetNetBackend === "function") {
      const allowlist =
        egressPolicy?.allowlist ??
        (this.egressBroker?.allowlist?.length ? this.egressBroker.allowlist : []);
      const denylist = [
        ...(this.egressBroker?.denylist || []),
        ...(egressPolicy?.denylist || []),
      ];
      internetBackend = await this.backend.createInternetNetBackend({
        sandboxId,
        allowlist,
        denylist,
        auditLog: this.egressBroker?.auditLog || null,
      });
    }
    return composeNetBackends({
      meshBackend,
      internetBackend,
      meshDomain: this.mesh.domain,
    });
  }

  _require(sandboxId, allowedStates = null) {
    const rec = this._sandboxes.get(sandboxId);
    if (!rec) throw new SandboxNotFoundError(sandboxId);
    if (allowedStates && !allowedStates.includes(rec.status)) {
      throw new SandboxStateError(sandboxId, rec.status, allowedStates);
    }
    return rec;
  }

  _publicView(rec) {
    return {
      id: rec.id,
      tenantId: rec.tenantId,
      distro: rec.distro,
      backend: rec.backend,
      status: rec.status,
      memoryMiB: rec.memoryMiB,
      cpus: rec.cpus,
      bootTimeMs: rec.bootTimeMs,
      fromWarmPool: rec.fromWarmPool,
      mounts: rec.mounts,
      internet: rec.internet,
      network: rec.network,
      snapshotId: rec.snapshotId,
      metadata: rec.metadata,
      createdAt: rec.createdAt,
      expiresAt: rec.expiresAt ? new Date(rec.expiresAt).toISOString() : null,
    };
  }

  getEgressPolicy(sandboxId) {
    const rec = this._require(sandboxId, ["running"]);
    return rec.egressPolicy || null;
  }

  get(sandboxId) {
    return this._publicView(this._require(sandboxId));
  }

  list(filter = {}) {
    const items = [];
    for (const rec of this._sandboxes.values()) {
      if (filter.tenantId && rec.tenantId !== filter.tenantId) continue;
      if (filter.status && rec.status !== filter.status) continue;
      items.push(this._publicView(rec));
    }
    return items;
  }

  async exec(sandboxId, command, opts = {}) {
    const rec = this._require(sandboxId, ["running"]);
    rec.lastActiveAt = Date.now();
    return rec._vm.exec(command, opts.args || [], {
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.user !== undefined ? { user: opts.user } : {}),
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.input !== undefined ? { input: opts.input } : {}),
      timeoutMs: opts.timeoutMs ?? 30_000,
    });
  }

  async spawnStream(sandboxId, command, opts = {}) {
    const rec = this._require(sandboxId, ["running"]);
    rec.lastActiveAt = Date.now();
    return rec._vm.spawnStream(command, opts.args || [], {
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.user !== undefined ? { user: opts.user } : {}),
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.input !== undefined ? { input: opts.input } : {}),
    });
  }

  async spawnPty(sandboxId, opts = {}) {
    const rec = this._require(sandboxId, ["running"]);
    rec.lastActiveAt = Date.now();
    const pty = await rec._vm.spawnPty(opts);
    rec._activePtys.add(pty);
    pty.ended.finally(() => rec._activePtys.delete(pty)).catch(() => {});
    return pty;
  }

  async attachPty(sandboxId, sessionId, opts = {}) {
    const rec = this._require(sandboxId, ["running"]);
    rec.lastActiveAt = Date.now();
    const pty = await rec._vm.attachPty(sessionId, opts);
    rec._activePtys.add(pty);
    pty.ended.finally(() => rec._activePtys.delete(pty)).catch(() => {});
    return pty;
  }

  async writeFile(sandboxId, filePath, content, opts = {}) {
    const rec = this._require(sandboxId, ["running"]);
    rec.lastActiveAt = Date.now();
    return rec._vm.writeFile(filePath, content, opts);
  }

  async readFile(sandboxId, filePath, opts = {}) {
    const rec = this._require(sandboxId, ["running"]);
    rec.lastActiveAt = Date.now();
    return rec._vm.readFile(filePath, opts);
  }

  async listFiles(sandboxId, dirPath = ".", opts = {}) {
    const rec = this._require(sandboxId, ["running"]);
    rec.lastActiveAt = Date.now();
    return rec._vm.listFiles(dirPath, opts);
  }

  /**
   * Proxy an HTTP request to a server listening inside the sandbox via AF_VSOCK.
   */
  async previewFetch(sandboxId, port, reqPath = "/", init = {}) {
    const rec = this._require(sandboxId, ["running"]);
    rec.lastActiveAt = Date.now();
    return rec._vm.fetch(port, reqPath, init);
  }

  /**
   * Snapshot guest memory & CPU state, destroy the running VM, and mark sandbox paused (Scale-to-Zero).
   */
  async pause(sandboxId) {
    const rec = this._require(sandboxId, ["running"]);
    this.mesh.detachVm(sandboxId);
    if (rec._activePtys) {
      for (const pty of Array.from(rec._activePtys)) {
        if (!pty.sessionId) {
          await pty.close().catch(() => {});
          rec._activePtys.delete(pty);
        }
      }
    }
    const rawSnapshot = await rec._vm.snapshot();
    const saved = await this.snapshots.save(rawSnapshot, {
      sandboxId,
      tenantId: rec.tenantId,
    });
    if (rec._activePtys) {
      rec._activePtys.clear();
    }
    rec._netBackend?.close?.();
    rec._vm?._netSwitch?.close?.();
    rec._netBackend = null;
    await rec._vm.destroy();
    rec._vm = null;
    rec.status = "paused";
    rec.snapshotId = saved.id;
    return this._publicView(rec);
  }

  /**
   * Restore a paused sandbox from its saved snapshot (matching SMP cpu count).
   */
  async resume(sandboxId) {
    const rec = this._require(sandboxId, ["paused"]);
    const snap = await this.snapshots.get(rec.snapshotId);
    if (!snap) {
      throw new SandboxNotFoundError(rec.snapshotId);
    }
    const netBackend = await this._buildNetBackend({
      sandboxId: rec.id,
      internet: rec.internet,
      egressPolicy: rec.egressPolicy,
      meshBackend: rec._meshNetBackend || null,
    });
    let vm;
    try {
      vm = await this.backend.spawn({
        id: rec.id,
        distro: rec.distro,
        memoryMiB: rec.memoryMiB,
        cpus: snap.cpus ?? rec.cpus,
        mounts: rec._mountsObj,
        net: netBackend || undefined,
        restore: snap,
      });
    } catch (err) {
      netBackend?.close?.();
      throw err;
    }
    const oldSnapshotId = rec.snapshotId;
    vm.id = rec.id;
    rec._vm = vm;
    rec._netBackend = netBackend;
    if (rec._meshNetBackend) {
      this.mesh.attachVm(rec.id, vm);
    }
    rec.status = "running";
    rec.snapshotId = null;
    rec.lastActiveAt = Date.now();
    if (oldSnapshotId) {
      await this.snapshots.delete(oldSnapshotId);
    }
    return this._publicView(rec);
  }

  async kill(sandboxId) {
    const rec = this._require(sandboxId);
    this.mesh.releasePeer(sandboxId);
    if (rec._activePtys) {
      for (const pty of Array.from(rec._activePtys)) {
        await pty.close().catch(() => {});
      }
      rec._activePtys.clear();
    }
    rec._netBackend?.close?.();
    rec._vm?._netSwitch?.close?.();
    rec._netBackend = null;
    if (rec._vm) {
      await rec._vm.destroy();
      rec._vm = null;
    }
    if (rec.snapshotId) {
      await this.snapshots.delete(rec.snapshotId);
    }
    rec.status = "stopped";
    this._sandboxes.delete(sandboxId);
    return { id: sandboxId, status: "stopped" };
  }

  async reapExpired() {
    const now = Date.now();
    const expired = [];
    for (const rec of this._sandboxes.values()) {
      if (rec.expiresAt && now >= rec.expiresAt) {
        expired.push(rec.id);
      }
    }
    for (const id of expired) {
      await this.kill(id).catch(() => {});
    }
    return expired;
  }

  stats() {
    let running = 0;
    let paused = 0;
    for (const rec of this._sandboxes.values()) {
      if (rec.status === "running") running++;
      else if (rec.status === "paused") paused++;
    }
    return {
      backend: this.backend.name,
      running,
      paused,
      total: this._sandboxes.size,
      maxSandboxes: this.maxSandboxes,
      warmPool: this.warmPool.stats(),
      snapshots: this.snapshots.list().length,
      snapshotStore: this.snapshots.stats(),
    };
  }

  async close() {
    clearInterval(this._reaper);
    for (const id of Array.from(this._sandboxes.keys())) {
      await this.kill(id).catch(() => {});
    }
    await this.snapshots.clear();
    await this.warmPool.drain();
  }
}

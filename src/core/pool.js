import { randomUUID } from "node:crypto";

/**
 * Stores frozen unkernel memory/CPU snapshots for pause/resume and boot-from-snapshot.
 */
export class SnapshotStore {
  constructor() {
    /** @type {Map<string, object>} */
    this._snapshots = new Map();
  }

  save(snapshot, meta = {}) {
    const snapshotId = meta.id || `snap_${randomUUID().slice(0, 12)}`;
    const record = {
      id: snapshotId,
      ...snapshot,
      ...meta,
      createdAt: new Date().toISOString(),
    };
    this._snapshots.set(snapshotId, record);
    return record;
  }

  get(snapshotId) {
    return this._snapshots.get(snapshotId) || null;
  }

  delete(snapshotId) {
    return this._snapshots.delete(snapshotId);
  }

  list() {
    return Array.from(this._snapshots.values()).map(({ payload: _ignored, ...rest }) => rest);
  }
}

/**
 * Pre-warms blank unkernel VM instances per template key so new sessions can skip cold boot.
 */
export class WarmPool {
  /**
   * @param {object} backend
   * @param {object} [options]
   */
  constructor(backend, options = {}) {
    this.backend = backend;
    this.maxPerTemplate = options.maxPerTemplate ?? 4;
    /** @type {Map<string, Array<object>>} */
    this._buckets = new Map();
    this.metrics = {
      hits: 0,
      misses: 0,
      prewarmed: 0,
    };
  }

  _key({ distro = "alpine", memoryMiB = 128, cpus = 1 }) {
    const distroName = typeof distro === "string" ? distro : distro?.name || "custom";
    return `${distroName}:${memoryMiB}:${cpus}`;
  }

  async prewarm(template, count = 1) {
    const key = this._key(template);
    const bucket = this._buckets.get(key) || [];
    this._buckets.set(key, bucket);

    const needed = Math.max(0, Math.min(count, this.maxPerTemplate - bucket.length));
    const tasks = [];
    for (let i = 0; i < needed; i++) {
      tasks.push(
        this.backend.spawn({
          distro: template.distro,
          memoryMiB: template.memoryMiB,
          cpus: template.cpus,
        })
      );
    }
    const vms = await Promise.all(tasks);
    for (const vm of vms) {
      bucket.push(vm);
      this.metrics.prewarmed++;
    }
    return bucket.length;
  }

  /**
   * Acquire a pre-warmed VM if the caller has no custom mounts/restore requirements.
   */
  async acquire(config) {
    const hasCustomMounts = config.mounts && Object.keys(config.mounts).length > 0;
    if (config.restore || hasCustomMounts || config.net) {
      this.metrics.misses++;
      return { vm: await this.backend.spawn(config), fromPool: false };
    }

    const key = this._key(config);
    const bucket = this._buckets.get(key);
    if (bucket && bucket.length > 0) {
      const vm = bucket.shift();
      this.metrics.hits++;
      // Replenish asynchronously without blocking caller
      this.prewarm(config, 1).catch(() => {});
      return { vm, fromPool: true };
    }

    this.metrics.misses++;
    return { vm: await this.backend.spawn(config), fromPool: false };
  }

  stats() {
    const queued = {};
    for (const [k, v] of this._buckets.entries()) {
      queued[k] = v.length;
    }
    return { ...this.metrics, queued };
  }

  async drain() {
    for (const bucket of this._buckets.values()) {
      while (bucket.length > 0) {
        const vm = bucket.pop();
        await vm.destroy();
      }
    }
    this._buckets.clear();
  }
}

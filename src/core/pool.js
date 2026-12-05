import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { SwitchableNetBackend } from "../security/net-policy.js";
import { QuotaExceededError } from "./errors.js";

/**
 * Stores frozen unkernel memory/CPU snapshots for pause/resume and boot-from-snapshot.
 * Supports optional disk persistence (`dir`) so paused sandboxes truly free Node.js RAM,
 * plus hard capacity quotas (`maxTotalBytes`, `maxSnapshots`).
 */
export class SnapshotStore {
  /**
   * @param {object} [options]
   * @param {string|null} [options.dir] - Optional directory on disk (e.g. /tmp/unkernel-snapshots)
   * @param {number} [options.maxTotalBytes] - Total snapshot storage cap (default: 512 MiB)
   * @param {number} [options.maxSnapshots] - Max stored snapshots (default: 64)
   */
  constructor(options = {}) {
    this.dir = options.dir ? path.resolve(options.dir) : null;
    this.maxTotalBytes = options.maxTotalBytes ?? 512 * 1024 * 1024;
    this.maxSnapshots = options.maxSnapshots ?? 64;
    this.totalBytes = 0;
    /** @type {Map<string, object>} */
    this._snapshots = new Map();
  }

  async save(snapshot, meta = {}) {
    const payload = snapshot.payload;
    const sizeBytes =
      snapshot.sizeBytes ?? payload?.byteLength ?? payload?.length ?? 0;

    if (this._snapshots.size >= this.maxSnapshots) {
      throw new QuotaExceededError(
        `Snapshot count limit (${this.maxSnapshots}) reached`,
        { count: this._snapshots.size, maxSnapshots: this.maxSnapshots }
      );
    }
    if (this.totalBytes + sizeBytes > this.maxTotalBytes) {
      throw new QuotaExceededError(
        `Snapshot storage quota exceeded (${this.totalBytes + sizeBytes} > ${this.maxTotalBytes} bytes)`,
        { totalBytes: this.totalBytes, incomingBytes: sizeBytes, maxTotalBytes: this.maxTotalBytes }
      );
    }

    const snapshotId = meta.id || `snap_${randomUUID().slice(0, 12)}`;
    const { payload: _p, ...rest } = snapshot;

    let filePath = null;
    let memPayload = payload;
    if (this.dir && payload instanceof Uint8Array) {
      await fs.mkdir(this.dir, { recursive: true });
      filePath = path.join(this.dir, `${snapshotId}.kwsnap`);
      await fs.writeFile(filePath, payload);
      // Drop binary payload from Node.js heap so pause() genuinely frees memory
      memPayload = null;
    }

    const record = {
      id: snapshotId,
      ...rest,
      ...meta,
      sizeBytes,
      storage: filePath ? "disk" : "memory",
      _filePath: filePath,
      payload: memPayload,
      createdAt: new Date().toISOString(),
    };
    this._snapshots.set(snapshotId, record);
    this.totalBytes += sizeBytes;
    return this._publicRecord(record);
  }

  async get(snapshotId) {
    const rec = this._snapshots.get(snapshotId);
    if (!rec) return null;
    if (rec._filePath) {
      const buf = await fs.readFile(rec._filePath);
      return {
        ...this._publicRecord(rec),
        payload: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      };
    }
    return rec;
  }

  async delete(snapshotId) {
    const rec = this._snapshots.get(snapshotId);
    if (!rec) return false;
    this._snapshots.delete(snapshotId);
    this.totalBytes = Math.max(0, this.totalBytes - (rec.sizeBytes || 0));
    if (rec._filePath) {
      await fs.rm(rec._filePath, { force: true }).catch(() => {});
    }
    return true;
  }

  async clear() {
    for (const id of Array.from(this._snapshots.keys())) {
      await this.delete(id);
    }
  }

  _publicRecord(rec) {
    const { payload: _p, _filePath: _f, ...pub } = rec;
    return pub;
  }

  list() {
    return Array.from(this._snapshots.values()).map((r) => this._publicRecord(r));
  }

  stats() {
    return {
      count: this._snapshots.size,
      totalBytes: this.totalBytes,
      maxTotalBytes: this.maxTotalBytes,
      maxSnapshots: this.maxSnapshots,
      storage: this.dir ? "disk" : "memory",
    };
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

  _key({ distro = "alpine", memoryMiB = 128, cpus = 1, hasNet = false }) {
    const distroName =
      typeof distro === "string" ? distro : distro?.oci || distro?.name || "custom";
    return `${distroName}:${memoryMiB}:${cpus}:${hasNet ? "net" : "isolated"}`;
  }

  async prewarm(template, count = 1) {
    const hasNet = Boolean(template.hasNet);
    const key = this._key({ ...template, hasNet });
    const bucket = this._buckets.get(key) || [];
    this._buckets.set(key, bucket);

    const needed = Math.max(0, Math.min(count, this.maxPerTemplate - bucket.length));
    const tasks = [];
    for (let i = 0; i < needed; i++) {
      tasks.push(
        (async () => {
          const netSwitch = hasNet ? new SwitchableNetBackend(null) : undefined;
          const vm = await this.backend.spawn({
            distro: template.distro,
            memoryMiB: template.memoryMiB,
            cpus: template.cpus,
            ...(netSwitch ? { net: netSwitch } : {}),
          });
          if (netSwitch) vm._netSwitch = netSwitch;
          return vm;
        })()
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
   * For networked VMs (`config.net`), binds the sandbox's NetBackend onto the VM's SwitchableNetBackend.
   */
  async acquire(config) {
    const hasCustomMounts = config.mounts && Object.keys(config.mounts).length > 0;
    if (config.restore || hasCustomMounts) {
      this.metrics.misses++;
      return { vm: await this.backend.spawn(config), fromPool: false };
    }

    const hasNet = Boolean(config.net);
    const key = this._key({ ...config, hasNet });
    const bucket = this._buckets.get(key);
    if (bucket && bucket.length > 0) {
      const vm = bucket.shift();
      if (hasNet && vm._netSwitch) {
        vm._netSwitch.setTarget(config.net);
      }
      this.metrics.hits++;
      this.prewarm(
        { distro: config.distro, memoryMiB: config.memoryMiB, cpus: config.cpus, hasNet },
        1
      ).catch(() => {});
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

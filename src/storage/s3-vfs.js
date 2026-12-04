import path from "node:path";
import { PolicyDeniedError } from "../core/errors.js";

/**
 * Pure-userspace Virtual S3 Filesystem adapter (no host FUSE CSI / privileged pod needed).
 * Bridges into unkernel's `mounts` (9p / custom FS) or MockBackend with:
 * - Strict tenant prefix confinement
 * - In-memory LRU object cache to hide S3 latency
 * - Optional read-only enforcement & max object size cap
 * - Access audit log
 */
export class S3VirtualFs {
  /**
   * @param {object} options
   * @param {string} options.bucket
   * @param {string} [options.prefix] - Tenant prefix, e.g. "tenants/acme/"
   * @param {boolean} [options.readOnly]
   * @param {number} [options.maxCacheEntries]
   * @param {number} [options.maxFileBytes]
   * @param {object} options.client - S3-like client { getObject(bucket, key), putObject(bucket, key, body), listObjects(bucket, prefix) }
   */
  constructor(options) {
    this.bucket = options.bucket;
    this.prefix = (options.prefix || "").replace(/^\/+|\/+$/g, "");
    this.readOnly = options.readOnly ?? true;
    this.maxCacheEntries = options.maxCacheEntries ?? 128;
    this.maxFileBytes = options.maxFileBytes ?? 16 * 1024 * 1024;
    this.client = options.client;

    /** @type {Map<string, string>} */
    this._cache = new Map();
    this.stats = { cacheHits: 0, cacheMisses: 0, writes: 0, reads: 0 };
    /** @type {Array<object>} */
    this.auditLog = [];
  }

  _resolveKey(relPath = "") {
    const clean = path.posix.normalize(`/${String(relPath || "")}`);
    if (clean.includes("..")) {
      throw new PolicyDeniedError(`Path traversal denied in S3VirtualFs: '${relPath}'`);
    }
    const trimmed = clean.replace(/^\/+/, "");
    return this.prefix ? (trimmed ? `${this.prefix}/${trimmed}` : this.prefix) : trimmed;
  }

  _cacheGet(key) {
    if (!this._cache.has(key)) return undefined;
    const val = this._cache.get(key);
    // Refresh LRU position
    this._cache.delete(key);
    this._cache.set(key, val);
    return val;
  }

  _cacheSet(key, val) {
    if (this._cache.has(key)) this._cache.delete(key);
    this._cache.set(key, val);
    if (this._cache.size > this.maxCacheEntries) {
      const oldest = this._cache.keys().next().value;
      this._cache.delete(oldest);
    }
  }

  async readFile(relPath) {
    const key = this._resolveKey(relPath);
    this.stats.reads++;
    const cached = this._cacheGet(key);
    if (cached !== undefined) {
      this.stats.cacheHits++;
      this._audit("read", key, { cached: true });
      return cached;
    }

    this.stats.cacheMisses++;
    const raw = await this.client.getObject(this.bucket, key);
    if (raw === null || raw === undefined) {
      throw new Error(`ENOENT: s3://${this.bucket}/${key}`);
    }
    const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
    if (Buffer.byteLength(text, "utf8") > this.maxFileBytes) {
      throw new PolicyDeniedError(`S3 object '${key}' exceeds maxFileBytes (${this.maxFileBytes})`);
    }
    this._cacheSet(key, text);
    this._audit("read", key, { cached: false, bytes: Buffer.byteLength(text, "utf8") });
    return text;
  }

  async writeFile(relPath, content) {
    if (this.readOnly) {
      throw new PolicyDeniedError(
        `Mount 's3://${this.bucket}/${this.prefix}' is read-only`,
        { relPath }
      );
    }
    const text = Buffer.isBuffer(content) ? content.toString("utf8") : String(content);
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > this.maxFileBytes) {
      throw new PolicyDeniedError(
        `Write to '${relPath}' (${bytes} bytes) exceeds maxFileBytes (${this.maxFileBytes})`
      );
    }
    const key = this._resolveKey(relPath);
    await this.client.putObject(this.bucket, key, text);
    this._cacheSet(key, text);
    this.stats.writes++;
    this._audit("write", key, { bytes });
    return { key, bytes };
  }

  async listDir(relPath = "") {
    const dirKey = this._resolveKey(relPath);
    const searchPrefix = dirKey ? `${dirKey}/` : "";
    const keys = await this.client.listObjects(this.bucket, searchPrefix);
    const seen = new Map();

    for (const fullKey of keys) {
      if (!fullKey.startsWith(searchPrefix)) continue;
      const rest = fullKey.slice(searchPrefix.length);
      if (!rest) continue;
      const [first, ...others] = rest.split("/");
      const type = others.length > 0 ? "directory" : "file";
      if (!seen.has(first) || type === "directory") {
        seen.set(first, { name: first, type });
      }
    }
    this._audit("list", dirKey, { count: seen.size });
    return Array.from(seen.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  _audit(op, key, meta = {}) {
    this.auditLog.push({ timestamp: new Date().toISOString(), op, bucket: this.bucket, key, ...meta });
  }
}

/**
 * In-memory S3 client implementation for local testing and unit tests.
 */
export class InMemoryS3Client {
  constructor(initialObjects = {}) {
    /** @type {Map<string, string>} */
    this._objects = new Map(Object.entries(initialObjects));
  }

  async getObject(bucket, key) {
    const full = `${bucket}/${key}`;
    return this._objects.has(full) ? this._objects.get(full) : null;
  }

  async putObject(bucket, key, body) {
    this._objects.set(`${bucket}/${key}`, String(body));
  }

  async listObjects(bucket, prefix = "") {
    const bucketPrefix = `${bucket}/`;
    const results = [];
    for (const full of this._objects.keys()) {
      if (!full.startsWith(bucketPrefix)) continue;
      const key = full.slice(bucketPrefix.length);
      if (key.startsWith(prefix)) {
        results.push(key);
      }
    }
    return results.sort();
  }
}

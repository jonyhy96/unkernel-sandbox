import { randomUUID } from "node:crypto";
import path from "node:path";
import { createGuardedInternetBackend } from "../security/net-policy.js";
import {
  BackendUnavailableError,
  ExecutionTimeoutError,
  PolicyDeniedError,
} from "./errors.js";
import { isOciImageReference, OciImageResolver } from "./oci.js";

/**
 * Inspect Node.js runtime capabilities required by pithings/unkernel (WebAssembly JSPI).
 */
export function detectJspiSupport() {
  const hasSuspending =
    typeof globalThis.WebAssembly !== "undefined" &&
    typeof globalThis.WebAssembly.Suspending === "function";
  const hasLegacySuspender =
    typeof globalThis.WebAssembly !== "undefined" &&
    typeof globalThis.WebAssembly.Suspender === "function";

  const nodeVersion = process.versions?.node || "unknown";
  const major = Number.parseInt(nodeVersion.split(".")[0] || "0", 10);

  let hint = "WebAssembly JSPI (WebAssembly.Suspending) is available.";
  if (!hasSuspending) {
    if (major >= 23 && major < 25) {
      hint =
        "Run Node.js with --experimental-wasm-jspi (or upgrade to Node 25+ where JSPI is enabled by default).";
    } else if (hasLegacySuspender || major === 22) {
      hint =
        "Node.js 22 only exposes the legacy WebAssembly.Suspender API. pithings/unkernel requires Node.js 24+ (--experimental-wasm-jspi) or Node.js 25+ with standard WebAssembly.Suspending. Use --backend mock for local testing on Node <= 22.";
    } else {
      hint =
        "pithings/unkernel requires Node.js 24+ (--experimental-wasm-jspi) or Node.js 25+ with WebAssembly.Suspending. Use --backend mock for local testing on older Node versions.";
    }
  }

  return {
    supported: hasSuspending,
    legacySuspender: hasLegacySuspender,
    nodeVersion,
    major,
    hint,
  };
}

/**
 * Normalize a POSIX path inside the guest sandbox.
 * Only resolves relative paths against `cwd` when `cwd` is explicitly provided;
 * otherwise keeps relative paths relative to the guest image's native working directory.
 * @param {string} targetPath
 * @param {string} [cwd]
 */
export function normalizeGuestPath(targetPath, cwd = undefined) {
  if (!targetPath || typeof targetPath !== "string") {
    throw new PolicyDeniedError("File path must be a non-empty string");
  }
  if (targetPath.startsWith("/")) {
    return path.posix.normalize(targetPath);
  }
  return cwd ? path.posix.normalize(path.posix.join(cwd, targetPath)) : path.posix.normalize(targetPath);
}

/**
 * Execute a promise with a wall-clock timeout.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} timeoutMs
 * @param {string} [label]
 * @returns {Promise<T>}
 */
async function withTimeout(promise, timeoutMs, label) {
  if (!timeoutMs || timeoutMs <= 0) {
    return promise;
  }
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new ExecutionTimeoutError(timeoutMs, label));
    }, timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Real pithings/unkernel backend adapter (Linux 7.x compiled to WebAssembly + kwemu).
 * Runs unmodified ARM64/RISC-V Linux distros inside Node.js without /dev/kvm.
 */
export class UnkernelBackend {
  constructor(options = {}) {
    this.name = "unkernel";
    this.defaultDistro = options.defaultDistro || "alpine";
    this.defaultMemoryMiB = options.defaultMemoryMiB || 128;
    this.defaultCpus = options.defaultCpus || 1;
    this.distroCache = new Map();
    this.ociResolver = options.ociResolver || new OciImageResolver(options.oci || {});
    this._modPromise = null;
  }

  async _loadModule() {
    if (!this._modPromise) {
      this._modPromise = (async () => {
        const jspi = detectJspiSupport();
        if (!jspi.supported) {
          throw new BackendUnavailableError(
            `WebAssembly JSPI is required by unkernel. ${jspi.hint}`,
            jspi
          );
        }
        try {
          return await import("unkernel");
        } catch (err) {
          throw new BackendUnavailableError(
            "The 'unkernel' package is not installed. Run `npm install unkernel` or start with `--backend mock`.",
            { cause: err?.message }
          );
        }
      })();
    }
    return this._modPromise;
  }

  async createInternetNetBackend({
    sandboxId,
    allowlist = [],
    denylist = [],
    auditLog = null,
  } = {}) {
    const mod = await this._loadModule();
    if (typeof mod.directBackend !== "function") {
      return null;
    }
    const inner = mod.directBackend();
    return createGuardedInternetBackend({
      inner,
      policyBackendFn: typeof mod.policyBackend === "function" ? mod.policyBackend : null,
      sandboxId,
      allowlist,
      denylist,
      auditLog,
    });
  }

  async _resolveDistro(mod, distroSpec) {
    if (!distroSpec || distroSpec === "base") {
      return { distro: undefined, ociMeta: null };
    }
    if (isOciImageReference(distroSpec)) {
      const ociMeta = await this.ociResolver.resolve(distroSpec);
      return { distro: ociMeta.diskPath, ociMeta };
    }
    if (typeof distroSpec === "object") {
      // Custom ARM64/RISC-V .erofs / .ext4 rootfs descriptor: { name, url, sha256, size }
      return { distro: distroSpec, ociMeta: null };
    }
    if (this.distroCache.has(distroSpec)) {
      return { distro: this.distroCache.get(distroSpec), ociMeta: null };
    }
    if (typeof mod.fetchDistro !== "function") {
      throw new BackendUnavailableError("Installed 'unkernel' module does not export fetchDistro()");
    }
    const fetched = await mod.fetchDistro(distroSpec);
    this.distroCache.set(distroSpec, fetched);
    return { distro: fetched, ociMeta: null };
  }

  async _resolveMounts(mod, mountsConfig) {
    if (!mountsConfig || Object.keys(mountsConfig).length === 0) {
      return undefined;
    }
    const resolved = {};
    for (const [guestPath, spec] of Object.entries(mountsConfig)) {
      if (!spec) continue;
      if (spec.hostPath && typeof mod.nodeFs === "function") {
        resolved[guestPath] = {
          fs: mod.nodeFs(spec.hostPath),
          readOnly: Boolean(spec.readOnly),
        };
      } else if (spec.memoryFiles && typeof mod.MemoryFs === "function") {
        resolved[guestPath] = {
          fs: new mod.MemoryFs(spec.memoryFiles),
          readOnly: Boolean(spec.readOnly),
        };
      } else {
        resolved[guestPath] = spec;
      }
    }
    return Object.keys(resolved).length > 0 ? resolved : undefined;
  }

  /**
   * Spawn a real unkernel Wasm Linux VM instance.
   * @param {object} config
   */
  async spawn(config = {}) {
    const mod = await this._loadModule();
    const distroSpec = config.distro ?? this.defaultDistro;
    const memoryMiB = config.memoryMiB ?? this.defaultMemoryMiB;
    const cpus = config.cpus ?? this.defaultCpus;
    const startedAt = Date.now();

    const { distro, ociMeta } = await this._resolveDistro(mod, distroSpec);
    const mounts = await this._resolveMounts(mod, config.mounts);

    const createOpts = {
      memoryMiB,
      cpus,
      ...(distro ? { distro } : {}),
      ...(mounts ? { mounts } : {}),
      ...(config.net ? { net: config.net } : {}),
    };

    if (config.restore) {
      const raw = config.restore.payload ?? config.restore;
      createOpts.restore =
        raw instanceof Uint8Array && typeof mod.decodeSnapshot === "function"
          ? mod.decodeSnapshot(raw)
          : raw;
    }

    const vm = await mod.createKernel(createOpts);
    const bootTimeMs = Date.now() - startedAt;

    return new UnkernelVMHandle({
      id: config.id || randomUUID(),
      vm,
      mod,
      distro:
        typeof distroSpec === "string"
          ? distroSpec
          : distroSpec?.oci || distroSpec?.name || "custom",
      memoryMiB,
      cpus,
      bootTimeMs,
      ociDefaults: ociMeta
        ? {
            env: ociMeta.env || {},
            cwd: ociMeta.workingDir || undefined,
            user: ociMeta.user || undefined,
            entrypoint: Array.isArray(ociMeta.entrypoint) ? ociMeta.entrypoint : [],
            cmd: Array.isArray(ociMeta.cmd) ? ociMeta.cmd : [],
          }
        : null,
    });
  }
}

class UnkernelVMHandle {
  constructor({ id, vm, mod, distro, memoryMiB, cpus, bootTimeMs, ociDefaults = null }) {
    this.id = id;
    this.backend = "unkernel";
    this._vm = vm;
    this._mod = mod;
    this.distro = distro;
    this.memoryMiB = memoryMiB;
    this.cpus = cpus;
    this.bootTimeMs = bootTimeMs;
    this._defaultEnv =
      ociDefaults?.env && Object.keys(ociDefaults.env).length > 0 ? ociDefaults.env : null;
    this._defaultCwd = ociDefaults?.cwd || undefined;
    this._defaultUser = ociDefaults?.user || undefined;
    this.ociEntrypoint = ociDefaults?.entrypoint || [];
    this.ociCmd = ociDefaults?.cmd || [];
    this.closed = false;
  }

  _mergeExecDefaults(opts = {}) {
    const cwd = opts.cwd || this._defaultCwd;
    const user = opts.user !== undefined ? opts.user : this._defaultUser;
    const env =
      this._defaultEnv || opts.env
        ? { ...(this._defaultEnv || {}), ...(opts.env || {}) }
        : undefined;
    return {
      ...(cwd ? { cwd } : {}),
      ...(user !== undefined ? { user } : {}),
      ...(env ? { env } : {}),
    };
  }

  async exec(command, args = [], opts = {}) {
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const started = Date.now();

    const controller = new AbortController();
    let timer;
    if (timeoutMs > 0) {
      timer = setTimeout(() => controller.abort(), timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
    }

    const execOpts = {
      ...this._mergeExecDefaults(opts),
      ...(opts.input !== undefined ? { input: opts.input } : {}),
      signal: controller.signal,
    };

    try {
      const res =
        args && args.length > 0
          ? await this._vm.exec(command, args, execOpts)
          : await this._vm.exec("sh", ["-c", command], execOpts);
      return {
        stdout: typeof res.stdout === "string" ? res.stdout : Buffer.from(res.stdout || "").toString("utf8"),
        stderr: typeof res.stderr === "string" ? res.stderr : Buffer.from(res.stderr || "").toString("utf8"),
        exitCode: res.exitCode ?? 0,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      if (controller.signal.aborted) {
        throw new ExecutionTimeoutError(timeoutMs, command);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async writeFile(filePath, content, opts = {}) {
    const target = normalizeGuestPath(filePath, opts.cwd);
    const b64 = Buffer.isBuffer(content)
      ? content.toString("base64")
      : Buffer.from(String(content), "utf8").toString("base64");

    const res = await this._vm.exec("sh", ["-c", 'base64 -d > "$1"', "--", target], {
      input: b64,
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.user !== undefined ? { user: opts.user } : {}),
    });
    if ((res.exitCode ?? 0) !== 0) {
      throw new Error(`Failed to write file '${target}': ${res.stderr || res.stdout}`);
    }
    return { path: target, bytes: Buffer.byteLength(content) };
  }

  async readFile(filePath, opts = {}) {
    const target = normalizeGuestPath(filePath, opts.cwd);
    const res = await this._vm.exec("base64", [target], {
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.user !== undefined ? { user: opts.user } : {}),
    });
    if ((res.exitCode ?? 0) !== 0) {
      throw new Error(`Failed to read file '${target}': ${res.stderr || "Not found"}`);
    }
    const raw = String(res.stdout || "").replace(/\s+/g, "");
    return Buffer.from(raw, "base64").toString("utf8");
  }

  async listFiles(dirPath = ".", opts = {}) {
    const target = normalizeGuestPath(dirPath || ".", opts.cwd);
    const res = await this._vm.exec("ls", ["-1ap", target], {
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.user !== undefined ? { user: opts.user } : {}),
    });
    if ((res.exitCode ?? 0) !== 0) {
      throw new Error(`Failed to list directory '${target}': ${res.stderr || "Not found"}`);
    }
    const lines = String(res.stdout || "")
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s && s !== "./" && s !== "../");
    return lines.map((entry) => {
      const isDir = entry.endsWith("/");
      const name = isDir ? entry.slice(0, -1) : entry;
      return {
        name,
        path: target === "." ? name : path.posix.join(target, name),
        type: isDir ? "directory" : "file",
      };
    });
  }

  async connect(port, opts = {}) {
    if (typeof this._vm.connect !== "function") {
      throw new BackendUnavailableError("Installed unkernel instance does not support vm.connect()");
    }
    return this._vm.connect(port, opts);
  }

  async spawnStream(command, args = [], opts = {}) {
    if (typeof this._vm.spawn !== "function") {
      throw new BackendUnavailableError("Installed unkernel instance does not support vm.spawn()");
    }
    const spawnOpts = {
      pty: false,
      ...this._mergeExecDefaults(opts),
    };
    const proc =
      args && args.length > 0
        ? await this._vm.spawn(command, args, spawnOpts)
        : await this._vm.spawn("sh", ["-c", command], spawnOpts);

    if (opts.input !== undefined && proc.stdin) {
      const writer = proc.stdin.getWriter();
      writer
        .write(opts.input)
        .then(() => writer.close())
        .catch(() => {});
    } else if (proc.stdin) {
      proc.stdin.close().catch(() => {});
    }

    return proc;
  }

  async spawnPty(opts = {}) {
    if (typeof this._vm.spawn !== "function") {
      throw new BackendUnavailableError("Installed unkernel instance does not support vm.spawn()");
    }
    const cols = Math.max(20, Math.min(500, Number(opts.cols) || 80));
    const rows = Math.max(5, Math.min(200, Number(opts.rows) || 24));
    const ptyOpts = {
      pty: true,
      cols,
      rows,
      term: opts.term || "xterm-256color",
      ...this._mergeExecDefaults(opts),
      ...(opts.detachable ? { detachable: true } : {}),
    };
    return this._vm.spawn(opts.command || undefined, opts.args || undefined, ptyOpts);
  }

  async attachPty(sessionId, opts = {}) {
    if (typeof this._vm.attach !== "function") {
      throw new BackendUnavailableError("Installed unkernel instance does not support vm.attach()");
    }
    return this._vm.attach(sessionId, opts);
  }

  async fetch(port, reqPath = "/", init = {}) {
    if (typeof this._vm.fetch !== "function") {
      throw new BackendUnavailableError("Installed unkernel instance does not support vm.fetch()");
    }
    const cleanPath = reqPath.startsWith("/") ? reqPath : `/${reqPath}`;
    return this._vm.fetch(`http://localhost:${port}${cleanPath}`, init);
  }

  async snapshot() {
    if (typeof this._vm.snapshot !== "function") {
      throw new BackendUnavailableError("Installed unkernel instance does not support vm.snapshot()");
    }
    const raw = await this._vm.snapshot({ stop: true });
    this.closed = true;
    const encoded =
      typeof this._mod?.encodeSnapshot === "function"
        ? this._mod.encodeSnapshot(raw)
        : raw;
    return {
      format: "unkernel-snapshot-v1",
      distro: this.distro,
      cpus: this.cpus,
      memoryMiB: this.memoryMiB,
      payload: encoded,
      sizeBytes: encoded?.byteLength ?? encoded?.length ?? 0,
    };
  }

  async destroy() {
    if (this.closed) return;
    this.closed = true;
    try {
      if (typeof this._vm.stop === "function") {
        await this._vm.stop({ code: 0, reason: "sandbox destroyed" });
      } else if (typeof this._vm.destroy === "function") {
        await this._vm.destroy();
      } else if (typeof this._vm.close === "function") {
        await this._vm.close();
      } else if (typeof this._vm.write === "function") {
        this._vm.write("poweroff\n");
      }
    } catch {
      // Best-effort cleanup
    }
  }
}

/**
 * Full-featured in-memory POSIX-like MockBackend for local development, offline CI,
 * and testing on Node 18+ without requiring unkernel/JSPI.
 */
export class MockBackend {
  constructor(options = {}) {
    this.name = "mock";
    this.defaultDistro = options.defaultDistro || "alpine";
    this.defaultMemoryMiB = options.defaultMemoryMiB || 128;
    this.defaultCpus = options.defaultCpus || 1;
  }

  async spawn(config = {}) {
    const startedAt = Date.now();
    const distroSpec = config.distro ?? this.defaultDistro;
    const distro =
      typeof distroSpec === "string"
        ? distroSpec
        : distroSpec?.oci || distroSpec?.name || "custom";
    const memoryMiB = config.memoryMiB ?? this.defaultMemoryMiB;
    const cpus = config.cpus ?? this.defaultCpus;

    const defaultHome = distro === "base" ? "/root" : "/home/user";
    let initialFiles = new Map([
      [
        "/etc/os-release",
        distro === "debian"
          ? 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm) [mock]"\nID=debian\n'
          : 'NAME="Alpine Linux"\nPRETTY_NAME="Alpine Linux [mock]"\nID=alpine\n',
      ],
      ["/etc/hostname", "unkernel\n"],
      ["/etc/hosts", "127.0.0.1 localhost unkernel\n"],
      ["/proc/version", "Linux version 7.0.0-wasm (unkernel@wasm) #1 SMP aarch64\n"],
    ]);
    let initialEnv = {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: defaultHome,
      USER: distro === "base" ? "root" : "user",
      SANDBOX_DISTRO: distro,
      SANDBOX_ARCH: "aarch64",
    };

    if (config.restore?.payload) {
      const parsed = JSON.parse(Buffer.from(config.restore.payload).toString("utf8"));
      initialFiles = new Map(Object.entries(parsed.files || {}));
      initialEnv = { ...initialEnv, ...(parsed.env || {}) };
    }

    return new MockVMHandle({
      id: config.id || randomUUID(),
      distro,
      memoryMiB,
      cpus,
      bootTimeMs: Date.now() - startedAt,
      files: initialFiles,
      env: initialEnv,
      mounts: config.mounts || {},
    });
  }
}

class MockVMHandle {
  constructor({ id, distro, memoryMiB, cpus, bootTimeMs, files, env, mounts }) {
    this.id = id;
    this.backend = "mock";
    this.distro = distro;
    this.memoryMiB = memoryMiB;
    this.cpus = cpus;
    this.bootTimeMs = bootTimeMs;
    /** @type {Map<string, string>} */
    this._files = files;
    this._env = env;
    this._mounts = mounts;
    this.closed = false;
  }

  _defaultCwd() {
    return this._env.HOME || "/home/user";
  }

  _findMount(guestPath) {
    const normalized = normalizeGuestPath(guestPath, this._defaultCwd());
    const entries = Object.entries(this._mounts).sort((a, b) => b[0].length - a[0].length);
    for (const [mountPoint, adapter] of entries) {
      const normMount = normalizeGuestPath(mountPoint, "/");
      if (normalized === normMount || normalized.startsWith(`${normMount}/`)) {
        const rel = normalized === normMount ? "" : normalized.slice(normMount.length + 1);
        return { mountPoint: normMount, rel, adapter };
      }
    }
    return null;
  }

  async writeFile(filePath, content, opts = {}) {
    const target = normalizeGuestPath(filePath, opts.cwd || this._defaultCwd());
    const text = Buffer.isBuffer(content) ? content.toString("utf8") : String(content);
    const mount = this._findMount(target);
    if (mount && typeof mount.adapter?.writeFile === "function") {
      await mount.adapter.writeFile(mount.rel, text);
      return { path: target, bytes: Buffer.byteLength(text) };
    }
    this._files.set(target, text);
    return { path: target, bytes: Buffer.byteLength(text) };
  }

  async readFile(filePath, opts = {}) {
    const target = normalizeGuestPath(filePath, opts.cwd || this._defaultCwd());
    const mount = this._findMount(target);
    if (mount && typeof mount.adapter?.readFile === "function") {
      return mount.adapter.readFile(mount.rel);
    }
    if (!this._files.has(target)) {
      throw new Error(`ENOENT: no such file '${target}'`);
    }
    return this._files.get(target);
  }

  async listFiles(dirPath = ".", opts = {}) {
    const baseCwd = opts.cwd || this._defaultCwd();
    const target = normalizeGuestPath(dirPath || ".", baseCwd);
    const mount = this._findMount(target);
    if (mount && typeof mount.adapter?.listDir === "function") {
      const items = await mount.adapter.listDir(mount.rel);
      return items.map((item) => ({
        name: item.name,
        path: path.posix.join(target, item.name),
        type: item.type || "file",
      }));
    }

    const prefix = target === "/" ? "/" : `${target}/`;
    const seen = new Map();
    const allPaths = [
      ...this._files.keys(),
      ...Object.keys(this._mounts).map((m) => normalizeGuestPath(m, "/")),
    ];
    for (const filePath of allPaths) {
      if (filePath.startsWith(prefix)) {
        const rest = filePath.slice(prefix.length);
        const [first, ...others] = rest.split("/");
        if (!first) continue;
        const isMountDir = Object.keys(this._mounts)
          .map((m) => normalizeGuestPath(m, "/"))
          .some((m) => m === path.posix.join(target, first));
        const type = others.length > 0 || isMountDir ? "directory" : "file";
        if (!seen.has(first) || type === "directory") {
          seen.set(first, {
            name: first,
            path: path.posix.join(target, first),
            type,
          });
        }
      }
    }
    return Array.from(seen.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  async exec(command, args = [], opts = {}) {
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const cwd = opts.cwd || this._defaultCwd();
    const env = { ...this._env, ...(opts.env || {}) };
    const started = Date.now();

    const run = async () => {
      const fullCmd =
        args && args.length > 0 ? `${command} ${args.join(" ")}`.trim() : String(command).trim();

      // Support chained `&&` statements
      const segments = fullCmd.split("&&").map((s) => s.trim()).filter(Boolean);
      let stdout = "";
      let stderr = "";
      let exitCode = 0;

      for (const seg of segments) {
        const res = await this._execSingle(seg, { cwd, env, input: opts.input });
        stdout += res.stdout;
        stderr += res.stderr;
        exitCode = res.exitCode;
        if (exitCode !== 0) break;
      }

      return {
        stdout,
        stderr,
        exitCode,
        durationMs: Date.now() - started,
      };
    };

    return withTimeout(run(), timeoutMs, command);
  }

  async _execSingle(line, ctx) {
    // Handle simple output redirection: `echo hello > /workspace/a.txt`
    const redirectMatch = line.match(/^(.*?)\s*(>>?)\s*(\S+)$/);
    if (redirectMatch) {
      const [, lhs, op, dest] = redirectMatch;
      const inner = await this._execSingle(lhs.trim(), ctx);
      if (inner.exitCode !== 0) return inner;
      const target = normalizeGuestPath(dest, ctx.cwd);
      let nextContent = inner.stdout;
      if (op === ">>") {
        let prev = "";
        try {
          prev = await this.readFile(target);
        } catch {
          prev = "";
        }
        nextContent = prev + nextContent;
      }
      await this.writeFile(target, nextContent);
      return { stdout: "", stderr: inner.stderr, exitCode: 0 };
    }

    const tokens = tokenizeShell(line);
    if (tokens.length === 0) return { stdout: "", stderr: "", exitCode: 0 };

    const [bin, ...rest] = tokens;
    switch (bin) {
      case "echo":
        return { stdout: `${rest.join(" ")}\n`, stderr: "", exitCode: 0 };
      case "uname":
        return {
          stdout: "Linux unkernel 7.0.0-wasm #1 SMP aarch64 GNU/Linux\n",
          stderr: "",
          exitCode: 0,
        };
      case "pwd":
        return { stdout: `${ctx.cwd}\n`, stderr: "", exitCode: 0 };
      case "env":
        return {
          stdout:
            Object.entries(ctx.env)
              .map(([k, v]) => `${k}=${v}`)
              .join("\n") + "\n",
          stderr: "",
          exitCode: 0,
        };
      case "cat": {
        if (rest.length === 0) {
          return { stdout: String(ctx.input || ""), stderr: "", exitCode: 0 };
        }
        let out = "";
        for (const p of rest) {
          try {
            out += await this.readFile(normalizeGuestPath(p, ctx.cwd));
          } catch (err) {
            return { stdout: out, stderr: `cat: ${p}: ${err.message}\n`, exitCode: 1 };
          }
        }
        return { stdout: out, stderr: "", exitCode: 0 };
      }
      case "ls": {
        const dir = rest.find((t) => !t.startsWith("-")) || ctx.cwd;
        const entries = await this.listFiles(normalizeGuestPath(dir, ctx.cwd));
        return {
          stdout: entries.map((e) => e.name).join("\n") + (entries.length ? "\n" : ""),
          stderr: "",
          exitCode: 0,
        };
      }
      case "mkdir":
        return { stdout: "", stderr: "", exitCode: 0 };
      case "touch": {
        for (const p of rest.filter((t) => !t.startsWith("-"))) {
          const target = normalizeGuestPath(p, ctx.cwd);
          if (!this._files.has(target)) {
            await this.writeFile(target, "");
          }
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      case "whoami":
        return { stdout: "root\n", stderr: "", exitCode: 0 };
      case "hostname":
        return { stdout: "unkernel\n", stderr: "", exitCode: 0 };
      case "date":
        return { stdout: `${new Date().toUTCString()}\n`, stderr: "", exitCode: 0 };
      case "id":
        return { stdout: "uid=0(root) gid=0(root) groups=0(root)\n", stderr: "", exitCode: 0 };
      case "help":
        return {
          stdout:
            "Mock shell built-ins: uname, pwd, ls, cat, echo, env, mkdir, touch, rm, whoami, id, hostname, date, sleep, exit\n" +
            "(Switch to --backend unkernel on Node 24+ for a full Alpine/Debian Linux shell.)\n",
          stderr: "",
          exitCode: 0,
        };
      case "rm": {
        for (const p of rest.filter((t) => !t.startsWith("-"))) {
          this._files.delete(normalizeGuestPath(p, ctx.cwd));
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      case "sleep": {
        const secs = Number.parseFloat(rest[0] || "0");
        await new Promise((r) => {
          const t = setTimeout(r, Math.max(0, secs * 1000));
          if (typeof t.unref === "function") t.unref();
        });
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      case "exit":
        return { stdout: "", stderr: "", exitCode: Number.parseInt(rest[0] || "0", 10) || 0 };
      default:
        return {
          stdout: "",
          stderr: `sh: ${bin}: command not found (mock backend)\n`,
          exitCode: 127,
        };
    }
  }

  async spawnStream(command, args = [], opts = {}) {
    const encoder = new TextEncoder();
    let killed = false;
    let resolveEnd;
    const ended = new Promise((r) => {
      resolveEnd = r;
    });

    const self = this;
    let stdoutCtrl;
    let stderrCtrl;
    const stdout = new ReadableStream({
      start(c) {
        stdoutCtrl = c;
      },
    });
    const stderr = new ReadableStream({
      start(c) {
        stderrCtrl = c;
      },
    });

    const closeStreams = () => {
      try { stdoutCtrl.close(); } catch {}
      try { stderrCtrl.close(); } catch {}
    };

    (async () => {
      try {
        const res = await self.exec(command, args, opts);
        if (!killed) {
          if (res.stdout) stdoutCtrl.enqueue(encoder.encode(res.stdout));
          if (res.stderr) stderrCtrl.enqueue(encoder.encode(res.stderr));
        }
        closeStreams();
        resolveEnd(
          killed ? { type: "signal", signal: 9, coreDumped: false } : { type: "exit", code: res.exitCode }
        );
      } catch {
        closeStreams();
        resolveEnd({ type: "closed" });
      }
    })();

    return {
      pid: 1001,
      exitCode: null,
      stdout,
      stderr,
      kill() {
        killed = true;
        closeStreams();
        resolveEnd({ type: "signal", signal: 9, coreDumped: false });
      },
      async close() {
        killed = true;
        closeStreams();
        resolveEnd({ type: "closed" });
      },
      ended,
    };
  }

  async spawnPty(opts = {}) {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let cols = Number(opts.cols) || 80;
    let rows = Number(opts.rows) || 24;
    let closed = false;
    let lineBuf = "";
    let outCtrl;
    let resolveEnd;
    const ended = new Promise((r) => {
      resolveEnd = r;
    });
    const self = this;
    const cwd = opts.cwd || this._defaultCwd();
    const promptStr = () => `${cwd} $ `;

    const output = new ReadableStream({
      start(c) {
        outCtrl = c;
        c.enqueue(encoder.encode(`unkernel-mock pty (${self.distro})\r\n${promptStr()}`));
      },
    });

    const emitOut = (text) => {
      if (closed) return;
      try {
        outCtrl.enqueue(encoder.encode(text));
      } catch {}
    };

    return {
      pid: 1002,
      pts: 0,
      get cols() {
        return cols;
      },
      get rows() {
        return rows;
      },
      sessionId: opts.detachable ? `mock_pty_${randomUUID().slice(0, 8)}` : undefined,
      output,
      async write(data) {
        if (closed) return;
        const text = typeof data === "string" ? data : decoder.decode(data);
        for (const ch of text) {
          if (ch === "\x03") {
            lineBuf = "";
            emitOut(`^C\r\n${promptStr()}`);
          } else if (ch === "\x04") {
            closed = true;
            emitOut("\r\nlogout\r\n");
            try { outCtrl.close(); } catch {}
            resolveEnd({ type: "exit", code: 0 });
            return;
          } else if (ch === "\r" || ch === "\n") {
            const cmd = lineBuf.trim();
            lineBuf = "";
            emitOut("\r\n");
            if (cmd === "exit") {
              closed = true;
              try { outCtrl.close(); } catch {}
              resolveEnd({ type: "exit", code: 0 });
              return;
            }
            if (cmd) {
              const res = await self.exec(cmd, [], { cwd, env: opts.env });
              if (res.stdout) emitOut(res.stdout.replace(/\n/g, "\r\n"));
              if (res.stderr) emitOut(res.stderr.replace(/\n/g, "\r\n"));
            }
            emitOut(promptStr());
          } else if (ch === "\x7f" || ch === "\b") {
            if (lineBuf.length > 0) {
              lineBuf = lineBuf.slice(0, -1);
              emitOut("\b \b");
            }
          } else {
            lineBuf += ch;
            emitOut(ch);
          }
        }
      },
      resize(c, r) {
        cols = c;
        rows = r;
      },
      kill() {
        if (closed) return;
        closed = true;
        try { outCtrl.close(); } catch {}
        resolveEnd({ type: "signal", signal: 15, coreDumped: false });
      },
      async close() {
        if (closed) return;
        closed = true;
        try { outCtrl.close(); } catch {}
        resolveEnd({ type: "closed" });
      },
      ended,
    };
  }

  async fetch(port, reqPath = "/") {
    const body = JSON.stringify({
      ok: true,
      sandboxId: this.id,
      port,
      path: reqPath,
      backend: "mock",
    });
    return {
      status: 200,
      headers: { "content-type": "application/json" },
      text: async () => body,
      json: async () => JSON.parse(body),
    };
  }

  async snapshot() {
    const serialized = Buffer.from(
      JSON.stringify({
        files: Object.fromEntries(this._files.entries()),
        env: this._env,
      }),
      "utf8"
    );
    return {
      format: "mock-snapshot-v1",
      distro: this.distro,
      cpus: this.cpus,
      memoryMiB: this.memoryMiB,
      payload: serialized,
      sizeBytes: serialized.byteLength,
    };
  }

  async destroy() {
    this.closed = true;
  }
}

function tokenizeShell(line) {
  const tokens = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

/**
 * Create a runtime backend ("unkernel" | "mock" | "auto").
 */
export async function createBackend(mode = "auto", options = {}) {
  if (mode === "mock") {
    return new MockBackend(options);
  }
  if (mode === "unkernel") {
    return new UnkernelBackend(options);
  }
  // Auto mode: prefer real unkernel when JSPI + package are available
  const jspi = detectJspiSupport();
  if (jspi.supported) {
    try {
      await import("unkernel");
      return new UnkernelBackend(options);
    } catch {
      // Fall through to mock
    }
  }
  return new MockBackend(options);
}

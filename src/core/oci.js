import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { SandboxError } from "./errors.js";

const execFileAsync = promisify(execFile);

const BUILTIN_DISTROS = new Set(["alpine", "debian", "base"]);

const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

const KW_INITTAB = [
  "::sysinit:/usr/lib/kw/rc",
  "::sysinit:/usr/lib/kw/net",
  "::respawn:/usr/bin/kwbox tty serve",
  "::ctrlaltdel:/run/kw-lower/bin/busybox reboot",
  "::shutdown:/usr/lib/kw/shutdown",
  "",
].join("\n");

const KW_INIT_SCRIPT = [
  "#!/run/kw-lower/bin/busybox sh",
  "exec /run/kw-lower/bin/busybox init",
  "",
].join("\n");

/**
 * Determine whether an image specifier string is an OCI image reference
 * (e.g. "alpine:3.20", "python:3.12-alpine", "ghcr.io/org/app:v1", "ubuntu@sha256:...").
 * Built-in unkernel catalog names ("alpine", "debian", "base") return false.
 */
export function isOciImageReference(spec) {
  if (spec && typeof spec === "object" && typeof spec.oci === "string") {
    return true;
  }
  if (typeof spec !== "string") return false;
  const trimmed = spec.trim();
  if (!trimmed || BUILTIN_DISTROS.has(trimmed)) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("./") || trimmed.startsWith("../")) {
    return false;
  }
  if (/^https?:\/\//i.test(trimmed)) return false;
  return trimmed.includes(":") || trimmed.includes("/") || trimmed.includes("@");
}

/**
 * Parse an OCI image reference into `{ registry, repository, reference, canonical }`.
 *
 * Examples:
 * - "python:3.12-alpine" -> registry-1.docker.io / library/python : 3.12-alpine
 * - "org/app:v1"         -> registry-1.docker.io / org/app : v1
 * - "ghcr.io/org/app:v2" -> ghcr.io / org/app : v2
 * - "alpine@sha256:..."  -> registry-1.docker.io / library/alpine @ sha256:...
 */
export function parseOciReference(rawRef) {
  const input = String(rawRef || "").trim();
  if (!input || /\s/.test(input) || input.includes("..")) {
    throw new SandboxError(`Invalid OCI image reference '${rawRef}'`, "INVALID_IMAGE_REF", 400);
  }

  let namePart = input;
  let reference = "latest";
  let isDigest = false;

  const atIdx = input.indexOf("@");
  if (atIdx !== -1) {
    namePart = input.slice(0, atIdx);
    reference = input.slice(atIdx + 1);
    isDigest = true;
    if (!/^sha256:[a-f0-9]{64}$/i.test(reference)) {
      throw new SandboxError(`Invalid OCI digest '${reference}'`, "INVALID_IMAGE_REF", 400);
    }
  } else {
    const lastSlash = input.lastIndexOf("/");
    const lastColon = input.lastIndexOf(":");
    if (lastColon > lastSlash) {
      namePart = input.slice(0, lastColon);
      reference = input.slice(lastColon + 1);
    }
    if (!/^[a-zA-Z0-9._-]{1,128}$/.test(reference)) {
      throw new SandboxError(`Invalid OCI tag '${reference}'`, "INVALID_IMAGE_REF", 400);
    }
  }

  const slashIdx = namePart.indexOf("/");
  let registry = "registry-1.docker.io";
  let repository = namePart;

  if (slashIdx === -1) {
    repository = `library/${namePart}`;
  } else {
    const first = namePart.slice(0, slashIdx);
    if (first.includes(".") || first.includes(":") || first === "localhost") {
      registry = first === "docker.io" || first === "index.docker.io" ? "registry-1.docker.io" : first;
      repository = namePart.slice(slashIdx + 1);
      if (registry === "registry-1.docker.io" && !repository.includes("/")) {
        repository = `library/${repository}`;
      }
    } else {
      repository = namePart;
    }
  }

  if (!repository || !/^[a-z0-9._/-]+$/i.test(repository)) {
    throw new SandboxError(`Invalid OCI repository '${repository}'`, "INVALID_IMAGE_REF", 400);
  }

  return {
    registry,
    repository,
    reference,
    isDigest,
    canonical: `${registry}/${repository}${isDigest ? "@" : ":"}${reference}`,
  };
}

/**
 * Parse a `WWW-Authenticate: Bearer realm="...",service="...",scope="..."` header.
 */
export function parseWwwAuthenticate(header) {
  if (!header || typeof header !== "string") return null;
  const trimmed = header.trim();
  const spaceIdx = trimmed.indexOf(" ");
  if (spaceIdx === -1) return { scheme: trimmed.toLowerCase(), params: {} };
  const scheme = trimmed.slice(0, spaceIdx).toLowerCase();
  const rest = trimmed.slice(spaceIdx + 1);
  const params = {};
  const re = /([a-zA-Z0-9_-]+)=(?:"([^"]*)"|([^,\s]*))/g;
  let m;
  while ((m = re.exec(rest)) !== null) {
    params[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : m[3];
  }
  return { scheme, params };
}

/**
 * Select the `linux/arm64` manifest entry from an OCI Image Index / Docker Manifest List.
 */
export function selectArm64Manifest(indexDoc, targetArch = "arm64", targetOs = "linux") {
  const manifests = Array.isArray(indexDoc?.manifests) ? indexDoc.manifests : [];
  const matches = manifests.filter((m) => {
    const p = m?.platform;
    if (!p) return false;
    if (p.os !== targetOs || p.architecture !== targetArch) return false;
    // Skip Docker BuildKit attestation manifests
    if (m.annotations?.["vnd.docker.reference.type"] === "attestation-manifest") return false;
    return true;
  });
  if (matches.length === 0) return null;
  // Prefer v8 variant when multiple arm64 entries exist
  return matches.find((m) => !m.platform.variant || m.platform.variant === "v8") || matches[0];
}

/**
 * Parse OCI image config `Env` array (`["KEY=VAL", ...]`) into a plain key-value object.
 */
export function parseOciEnv(envList) {
  const out = {};
  if (!Array.isArray(envList)) return out;
  for (const item of envList) {
    if (typeof item !== "string") continue;
    const eq = item.indexOf("=");
    if (eq > 0) {
      out[item.slice(0, eq)] = item.slice(eq + 1);
    }
  }
  return out;
}

async function findExecutable(candidates) {
  for (const bin of candidates) {
    try {
      await fs.access(bin, fs.constants.X_OK);
      return bin;
    } catch {
      // try next
    }
  }
  return null;
}

/**
 * Apply OCI layer whiteout markers (`.wh..wh..opq` and `.wh.<name>`) inside `rootfsDir`
 * based on a tar entry listing before extracting the layer.
 */
async function applyWhiteouts(rootfsDir, tarEntries) {
  const opaqueDirs = [];
  const deletions = [];

  for (const rawEntry of tarEntries) {
    const clean = rawEntry.replace(/^\.?\//, "").replace(/\/+$/, "");
    if (!clean || clean.includes("..")) continue;
    const base = path.posix.basename(clean);
    const dir = path.posix.dirname(clean);
    if (base === ".wh..wh..opq") {
      opaqueDirs.push(dir === "." ? "" : dir);
    } else if (base.startsWith(".wh.") && !base.startsWith(".wh..wh.")) {
      const targetName = base.slice(4);
      deletions.push(dir === "." ? targetName : path.posix.join(dir, targetName));
    }
  }

  for (const relDir of opaqueDirs) {
    const absDir = path.resolve(rootfsDir, relDir);
    if (!absDir.startsWith(rootfsDir)) continue;
    try {
      const existing = await fs.readdir(absDir);
      for (const name of existing) {
        await fs.rm(path.join(absDir, name), { recursive: true, force: true });
      }
    } catch {
      // Directory doesn't exist yet
    }
  }

  for (const relTarget of deletions) {
    const absTarget = path.resolve(rootfsDir, relTarget);
    if (!absTarget.startsWith(rootfsDir) || absTarget === rootfsDir) continue;
    await fs.rm(absTarget, { recursive: true, force: true }).catch(() => {});
  }
}

async function cleanupWhiteoutMarkers(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.name.startsWith(".wh.")) {
      await fs.rm(full, { recursive: true, force: true }).catch(() => {});
    } else if (entry.isDirectory()) {
      await cleanupWhiteoutMarkers(full);
    }
  }
}

/**
 * Zero-privilege OCI Registry v2 puller & EROFS/EXT4 rootfs cache for unkernel.
 * Pulls `linux/arm64` OCI images without Docker Daemon or root privileges, injects
 * unkernel's `/usr/local/sbin/kw-init` + `/etc/inittab` bootstrap, packs with `mkfs.erofs`
 * (or `mke2fs -t ext4 -L kwroot`), and caches by manifest digest on disk.
 */
export class OciImageResolver {
  /**
   * @param {object} [options]
   * @param {string} [options.cacheDir]
   * @param {number} [options.maxImageBytes]
   * @param {typeof fetch} [options.fetchImpl]
   * @param {string[]} [options.insecureRegistries]
   * @param {{ username?: string, password?: string, token?: string } | null} [options.defaultAuth]
   */
  constructor(options = {}) {
    const baseCache =
      process.env.UNKERNEL_CACHE_DIR || path.join(os.homedir(), ".cache", "unkernel");
    this.cacheDir = path.resolve(options.cacheDir || path.join(baseCache, "oci"));
    this.maxImageBytes = options.maxImageBytes ?? 1024 * 1024 * 1024; // 1 GiB compressed layers cap
    this._fetch = options.fetchImpl || globalThis.fetch;
    this.insecureRegistries = new Set(options.insecureRegistries || []);
    this.defaultAuth = options.defaultAuth || null;
    /** @type {Map<string, Promise<object>>} */
    this._inflight = new Map();
    /** @type {Map<string, { digest: string, expiresAt: number }>} short tag->digest cache */
    this._tagCache = new Map();
    this.tagCacheTtlMs = options.tagCacheTtlMs ?? 5 * 60 * 1000;
  }

  async _tryLoadCachedMeta(manifestDigest) {
    if (!manifestDigest) return null;
    const digestKey = manifestDigest.replace(/[^a-zA-Z0-9._-]/g, "_");
    const cachedMetaPath = path.join(this.cacheDir, `${digestKey}.meta.json`);
    try {
      const metaRaw = await fs.readFile(cachedMetaPath, "utf8");
      const meta = JSON.parse(metaRaw);
      if (meta.diskPath) {
        await fs.access(meta.diskPath);
        return { ...meta, fromCache: true };
      }
    } catch {
      return null;
    }
    return null;
  }

  _registryOrigin(registry) {
    const proto = this.insecureRegistries.has(registry) ? "http" : "https";
    return `${proto}://${registry}`;
  }

  _authHeaderFor(auth) {
    if (!auth) return null;
    if (auth.token) return `Bearer ${auth.token}`;
    if (auth.username && auth.password !== undefined) {
      return `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}`;
    }
    return null;
  }

  async _registryFetch(url, { accept, auth = null, bearerToken = null } = {}) {
    const headers = {};
    if (accept) headers.accept = accept;
    if (bearerToken) {
      headers.authorization = `Bearer ${bearerToken}`;
    } else {
      const staticAuth = this._authHeaderFor(auth || this.defaultAuth);
      if (staticAuth) headers.authorization = staticAuth;
    }

    let res = await this._fetch(url, { headers, redirect: "follow" });
    if (res.status === 401 && !bearerToken) {
      const challenge = parseWwwAuthenticate(res.headers.get("www-authenticate"));
      if (challenge?.scheme === "bearer" && challenge.params.realm) {
        const tokenUrl = new URL(challenge.params.realm);
        if (challenge.params.service) tokenUrl.searchParams.set("service", challenge.params.service);
        if (challenge.params.scope) tokenUrl.searchParams.set("scope", challenge.params.scope);
        const tokHeaders = {};
        const staticAuth = this._authHeaderFor(auth || this.defaultAuth);
        if (staticAuth) tokHeaders.authorization = staticAuth;

        const tokRes = await this._fetch(tokenUrl.toString(), { headers: tokHeaders });
        if (!tokRes.ok) {
          throw new SandboxError(
            `OCI registry authentication failed (${tokRes.status}) for ${url}`,
            "OCI_AUTH_FAILED",
            502
          );
        }
        const tokJson = await tokRes.json();
        const nextToken = tokJson.token || tokJson.access_token;
        if (!nextToken) {
          throw new SandboxError("OCI registry auth server returned no token", "OCI_AUTH_FAILED", 502);
        }
        res = await this._fetch(url, {
          headers: { ...headers, authorization: `Bearer ${nextToken}` },
          redirect: "follow",
        });
        return { res, token: nextToken };
      }
    }
    return { res, token: bearerToken };
  }

  /**
   * Resolve an OCI image reference (string or `{ oci, auth }`) into a local cached
   * `.erofs` / `.ext4` rootfs path + OCI config metadata (`env`, `workingDir`, `user`).
   */
  async resolve(imageSpec) {
    const rawRef = typeof imageSpec === "string" ? imageSpec : imageSpec?.oci;
    const auth = typeof imageSpec === "object" ? imageSpec?.auth || null : null;
    const parsed = parseOciReference(rawRef);

    const inflightKey = parsed.canonical;
    if (this._inflight.has(inflightKey)) {
      return this._inflight.get(inflightKey);
    }

    const promise = this._resolveUncached(parsed, auth).finally(() => {
      this._inflight.delete(inflightKey);
    });
    this._inflight.set(inflightKey, promise);
    return promise;
  }

  async _resolveUncached(parsed, auth) {
    await fs.mkdir(this.cacheDir, { recursive: true });

    // 0. Instant cache hit for pinned digest or recently-resolved tag (0 network calls)
    if (parsed.isDigest) {
      const hit = await this._tryLoadCachedMeta(parsed.reference);
      if (hit) return hit;
    } else if (this.tagCacheTtlMs > 0) {
      const tagHit = this._tagCache.get(parsed.canonical);
      if (tagHit && Date.now() < tagHit.expiresAt) {
        const hit = await this._tryLoadCachedMeta(tagHit.digest);
        if (hit) return hit;
      }
    }

    const origin = this._registryOrigin(parsed.registry);

    // 1. Fetch top-level manifest (or index)
    const manifestUrl = `${origin}/v2/${parsed.repository}/manifests/${parsed.reference}`;
    const { res: topRes, token } = await this._registryFetch(manifestUrl, {
      accept: MANIFEST_ACCEPT,
      auth,
    });
    if (!topRes.ok) {
      throw new SandboxError(
        `Failed to fetch OCI manifest for '${parsed.canonical}' (HTTP ${topRes.status})`,
        "OCI_MANIFEST_ERROR",
        topRes.status === 404 ? 404 : 502
      );
    }
    const topDoc = await topRes.json();

    let manifest = topDoc;
    let manifestDigest = topRes.headers.get("docker-content-digest") || null;

    // 2. If multi-arch Image Index / Manifest List, pick linux/arm64
    if (Array.isArray(topDoc.manifests)) {
      const selected = selectArm64Manifest(topDoc, "arm64", "linux");
      if (!selected) {
        const available = topDoc.manifests
          .filter((m) => m.platform && m.platform.architecture !== "unknown")
          .map((m) => `${m.platform.os}/${m.platform.architecture}`)
          .join(", ");
        throw new SandboxError(
          `OCI image '${parsed.canonical}' does not provide a linux/arm64 manifest (available: ${available || "none"}). unkernel requires linux/arm64 userland.`,
          "UNSUPPORTED_IMAGE_ARCH",
          400
        );
      }
      manifestDigest = selected.digest;

      // Check disk cache immediately before downloading arm64 manifest or layers
      const earlyHit = await this._tryLoadCachedMeta(manifestDigest);
      if (earlyHit) {
        if (!parsed.isDigest && this.tagCacheTtlMs > 0) {
          this._tagCache.set(parsed.canonical, {
            digest: manifestDigest,
            expiresAt: Date.now() + this.tagCacheTtlMs,
          });
        }
        return earlyHit;
      }

      const armUrl = `${origin}/v2/${parsed.repository}/manifests/${selected.digest}`;
      const { res: armRes } = await this._registryFetch(armUrl, {
        accept: MANIFEST_ACCEPT,
        auth,
        bearerToken: token,
      });
      if (!armRes.ok) {
        throw new SandboxError(
          `Failed to fetch linux/arm64 manifest '${selected.digest}' (HTTP ${armRes.status})`,
          "OCI_MANIFEST_ERROR",
          502
        );
      }
      manifest = await armRes.json();
    }

    if (!Array.isArray(manifest.layers) || manifest.layers.length === 0) {
      throw new SandboxError(
        `OCI manifest for '${parsed.canonical}' contains no layers`,
        "OCI_INVALID_MANIFEST",
        400
      );
    }

    if (!manifestDigest) {
      manifestDigest = `sha256:${createHash("sha256").update(JSON.stringify(manifest)).digest("hex")}`;
    }

    const digestKey = manifestDigest.replace(/[^a-zA-Z0-9._-]/g, "_");
    const cachedMetaPath = path.join(this.cacheDir, `${digestKey}.meta.json`);

    // 3. Fast cache hit check (single-arch manifest path)
    const cachedHit = await this._tryLoadCachedMeta(manifestDigest);
    if (cachedHit) {
      if (!parsed.isDigest && this.tagCacheTtlMs > 0) {
        this._tagCache.set(parsed.canonical, {
          digest: manifestDigest,
          expiresAt: Date.now() + this.tagCacheTtlMs,
        });
      }
      return cachedHit;
    }

    // 4. Fetch OCI config blob & validate architecture
    let ociConfig = {
      env: {},
      workingDir: null,
      user: null,
      entrypoint: [],
      cmd: [],
      architecture: "arm64",
    };
    if (manifest.config?.digest) {
      const cfgUrl = `${origin}/v2/${parsed.repository}/blobs/${manifest.config.digest}`;
      const { res: cfgRes } = await this._registryFetch(cfgUrl, { auth, bearerToken: token });
      if (cfgRes.ok) {
        const cfgJson = await cfgRes.json();
        const arch = cfgJson.architecture || "arm64";
        if (arch !== "arm64" && arch !== "aarch64" && arch !== "riscv64") {
          throw new SandboxError(
            `OCI image '${parsed.canonical}' targets architecture '${arch}'; unkernel requires 'linux/arm64'`,
            "UNSUPPORTED_IMAGE_ARCH",
            400
          );
        }
        ociConfig = {
          architecture: arch,
          env: parseOciEnv(cfgJson.config?.Env),
          workingDir: cfgJson.config?.WorkingDir || null,
          user: cfgJson.config?.User || null,
          entrypoint: Array.isArray(cfgJson.config?.Entrypoint) ? cfgJson.config.Entrypoint : [],
          cmd: Array.isArray(cfgJson.config?.Cmd) ? cfgJson.config.Cmd : [],
        };
      }
    }

    // 5. Download all layers concurrently, then extract sequentially in strict OCI layer order
    const workDir = await fs.mkdtemp(path.join(this.cacheDir, `.build-${digestKey.slice(0, 16)}-`));
    const rootfsDir = path.join(workDir, "rootfs");
    await fs.mkdir(rootfsDir, { recursive: true });

    try {
      let totalDownloadBytes = 0;
      const downloadedLayers = await Promise.all(
        manifest.layers.map(async (layer, i) => {
          const mediaType = String(layer.mediaType || "");
          const blobUrl = `${origin}/v2/${parsed.repository}/blobs/${layer.digest}`;
          const { res: blobRes } = await this._registryFetch(blobUrl, { auth, bearerToken: token });
          if (!blobRes.ok) {
            throw new SandboxError(
              `Failed to download OCI layer ${i + 1}/${manifest.layers.length} (${layer.digest}, HTTP ${blobRes.status})`,
              "OCI_LAYER_ERROR",
              502
            );
          }
          const buf = Buffer.from(await blobRes.arrayBuffer());
          totalDownloadBytes += buf.byteLength;
          if (totalDownloadBytes > this.maxImageBytes) {
            throw new SandboxError(
              `OCI image '${parsed.canonical}' exceeds max size limit (${this.maxImageBytes} bytes)`,
              "OCI_IMAGE_TOO_LARGE",
              413
            );
          }
          const isZstd = mediaType.includes("zstd");
          const isGzip =
            mediaType.includes("gzip") ||
            (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b);
          const layerFile = path.join(
            workDir,
            `layer-${i}${isZstd ? ".tar.zst" : isGzip ? ".tar.gz" : ".tar"}`
          );
          await fs.writeFile(layerFile, buf);
          return { layerFile, isZstd, isGzip };
        })
      );

      for (const { layerFile, isZstd, isGzip } of downloadedLayers) {
        const tarFlags = isZstd ? ["--zstd"] : isGzip ? ["-z"] : [];
        // List entries first to process OCI whiteouts cleanly
        const { stdout: listOut } = await execFileAsync("tar", [...tarFlags, "-tf", layerFile], {
          maxBuffer: 32 * 1024 * 1024,
        });
        const entries = listOut.split("\n").filter(Boolean);
        await applyWhiteouts(rootfsDir, entries);

        await execFileAsync(
          "tar",
          [
            ...tarFlags,
            "-xf",
            layerFile,
            "-C",
            rootfsDir,
            "--no-same-owner",
            "--delay-directory-restore",
            "--exclude=./dev/*",
            "--exclude=dev/*",
          ],
          { maxBuffer: 16 * 1024 * 1024 }
        );
        await cleanupWhiteoutMarkers(rootfsDir);
        await fs.rm(layerFile, { force: true });
      }

      // 6. Inject unkernel PID 1 bootstrap (/usr/local/sbin/kw-init + /etc/inittab)
      await this._injectUnkernelBootstrap(rootfsDir, parsed, manifestDigest);

      // 7. Pack into read-only kwroot image (.erofs preferred, .ext4 fallback)
      const { diskPath, fsType, sizeBytes } = await this._packRootfs(rootfsDir, digestKey, workDir);

      const meta = {
        name: parsed.canonical,
        digest: manifestDigest,
        fsType,
        diskPath,
        sizeBytes,
        env: ociConfig.env,
        workingDir: ociConfig.workingDir,
        user: ociConfig.user,
        entrypoint: ociConfig.entrypoint,
        cmd: ociConfig.cmd,
        architecture: ociConfig.architecture,
        cachedAt: new Date().toISOString(),
      };
      const tmpMeta = `${cachedMetaPath}.tmp-${process.pid}`;
      await fs.writeFile(tmpMeta, JSON.stringify(meta, null, 2), "utf8");
      await fs.rename(tmpMeta, cachedMetaPath);

      if (!parsed.isDigest && this.tagCacheTtlMs > 0) {
        this._tagCache.set(parsed.canonical, {
          digest: manifestDigest,
          expiresAt: Date.now() + this.tagCacheTtlMs,
        });
      }

      return { ...meta, fromCache: false };
    } finally {
      await execFileAsync("chmod", ["-R", "u+rwX", workDir]).catch(() => {});
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async _injectUnkernelBootstrap(rootfsDir, parsed, manifestDigest) {
    const sbinDir = path.join(rootfsDir, "usr", "local", "sbin");
    const etcDir = path.join(rootfsDir, "etc");
    const libDir = path.join(rootfsDir, "usr", "lib");
    await fs.mkdir(sbinDir, { recursive: true });
    await fs.mkdir(etcDir, { recursive: true });
    await fs.mkdir(libDir, { recursive: true });

    // Ensure standard mountpoints exist for pivot_root & unkernel init
    for (const d of ["dev", "proc", "sys", "run", "tmp", "mnt", "data"]) {
      await fs.mkdir(path.join(rootfsDir, d), { recursive: true });
    }

    await fs.writeFile(path.join(etcDir, "inittab"), KW_INITTAB, "utf8");
    const kwInitPath = path.join(sbinDir, "kw-init");
    await fs.writeFile(kwInitPath, KW_INIT_SCRIPT, { mode: 0o755 });
    await fs.chmod(kwInitPath, 0o755);

    const safeDistroName = parsed.repository.replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 32) || "oci";
    await fs.writeFile(path.join(libDir, "kw-distro"), `${safeDistroName}\n`, "utf8");
    await fs.writeFile(path.join(libDir, "kw-image"), `${manifestDigest}\n`, "utf8");
  }

  async _packRootfs(rootfsDir, digestKey, workDir) {
    const mkfsErofs = await findExecutable(["/usr/bin/mkfs.erofs", "/usr/sbin/mkfs.erofs", "/sbin/mkfs.erofs"]);
    if (mkfsErofs) {
      const tmpOut = path.join(workDir, `${digestKey}.erofs`);
      const finalOut = path.join(this.cacheDir, `${digestKey}.erofs`);
      // unkernel's Linux 7.x kernel supports zstd-compressed and uncompressed EROFS (not lz4hc);
      // level=1 gives near-instant first-pull packing while keeping compact image sizes
      await execFileAsync(mkfsErofs, ["-L", "kwroot", "--all-root", "-zzstd,level=1", tmpOut, rootfsDir], {
        maxBuffer: 16 * 1024 * 1024,
      });
      await fs.rename(tmpOut, finalOut);
      const st = await fs.stat(finalOut);
      return { diskPath: finalOut, fsType: "erofs", sizeBytes: st.size };
    }

    const mke2fs = await findExecutable(["/usr/sbin/mke2fs", "/sbin/mke2fs", "/usr/bin/mke2fs"]);
    if (!mke2fs) {
      throw new SandboxError(
        "Neither mkfs.erofs (erofs-utils) nor mke2fs (e2fsprogs) is installed on the host to pack OCI rootfs images",
        "ROOTFS_PACKER_MISSING",
        500
      );
    }

    const { stdout: duOut } = await execFileAsync("du", ["-sk", rootfsDir]);
    const usedKb = Number.parseInt(duOut.trim().split(/\s+/)[0], 10) || 16384;
    // Leave generous headroom for ext4 inode tables & metadata
    const sizeMb = Math.max(32, Math.ceil((usedKb * 1.45) / 1024) + 20);
    const tmpOut = path.join(workDir, `${digestKey}.ext4`);
    const finalOut = path.join(this.cacheDir, `${digestKey}.ext4`);
    await execFileAsync("truncate", ["-s", `${sizeMb}M`, tmpOut]);
    await execFileAsync(mke2fs, ["-t", "ext4", "-L", "kwroot", "-d", rootfsDir, "-F", tmpOut], {
      maxBuffer: 16 * 1024 * 1024,
    });
    await fs.rename(tmpOut, finalOut);
    const st = await fs.stat(finalOut);
    return { diskPath: finalOut, fsType: "ext4", sizeBytes: st.size };
  }
}

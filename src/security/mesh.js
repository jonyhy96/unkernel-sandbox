import { PolicyDeniedError } from "../core/errors.js";

const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Normalize an explicit opt-in network spec.
 * Returns null if the sandbox is not requesting mesh attachment (default isolated).
 *
 * @param {string | { id: string, hostname?: string, allowedPorts?: number[] } | null | undefined} spec
 * @param {string} fallbackHostname
 */
export function normalizeNetworkSpec(spec, fallbackHostname) {
  if (!spec) return null;
  const obj = typeof spec === "string" ? { id: spec } : spec;
  const id = String(obj.id || "").trim().toLowerCase();
  if (!id || !NAME_RE.test(id)) {
    throw new PolicyDeniedError(
      `Invalid network id '${obj.id}'. Must match lowercase DNS label (a-z, 0-9, '-')`,
      { networkId: obj.id }
    );
  }

  const rawHost = String(obj.hostname || fallbackHostname)
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
  if (!rawHost || !NAME_RE.test(rawHost)) {
    throw new PolicyDeniedError(`Invalid mesh hostname '${obj.hostname}'`, {
      hostname: obj.hostname,
    });
  }

  let allowedPorts = null;
  if (Array.isArray(obj.allowedPorts)) {
    allowedPorts = obj.allowedPorts.map((p) => {
      const n = Number.parseInt(String(p), 10);
      if (Number.isNaN(n) || n < 1 || n > 65535) {
        throw new PolicyDeniedError(`Invalid port '${p}' in network.allowedPorts`);
      }
      return n;
    });
  }

  return { id, hostname: rawHost, allowedPorts };
}

/**
 * Zero-Trust In-Memory Virtual TCP Mesh between unkernel sandboxes.
 *
 * - Default deny: sandboxes only join a mesh when explicitly configured with `network`.
 * - Strict tenant & network isolation: peers can only resolve and connect to sandboxes
 *   sharing the exact same `(tenantId, networkId)`.
 * - Optional per-sandbox `allowedPorts` ingress ACL.
 * - Zero host sockets / zero iptables / zero root privileges: relays TCP flows directly
 *   over `unkernel` `NetBackend` -> target `AF_VSOCK` `vm.connect(port)`.
 */
export class SandboxMesh {
  /**
   * @param {object} [options]
   * @param {string} [options.domain] - DNS suffix for mesh peers (default: "mesh")
   */
  constructor(options = {}) {
    this.domain = (options.domain || "mesh").replace(/^\.+|\.+$/g, "").toLowerCase();
    this._nextIpSeq = 1;
    /** @type {Map<string, object>} keyed by sandboxId */
    this._peersById = new Map();
    /** @type {Map<string, object>} keyed by virtual IPv4 string */
    this._peersByIp = new Map();
    /** @type {Map<string, object>} keyed by `${tenantId}:${networkId}:${hostname}` */
    this._peersByHost = new Map();
    /** @type {Array<object>} */
    this.auditLog = [];
  }

  _allocateIp() {
    const seq = this._nextIpSeq++;
    const third = (seq >> 8) & 0xff;
    const fourth = seq & 0xff;
    if (fourth === 0 || fourth === 255) {
      return this._allocateIp();
    }
    return `10.88.${third}.${fourth}`;
  }

  _hostKey(tenantId, networkId, hostname) {
    return `${tenantId}:${networkId}:${hostname.toLowerCase()}`;
  }

  /**
   * Reserve a virtual IP and DNS hostname for a sandbox before booting its VM,
   * and return the `unkernel`-compatible `NetBackend` to pass as `createKernel({ net })`.
   */
  allocatePeer({ sandboxId, tenantId, networkId, hostname, allowedPorts = null }) {
    const hKey = this._hostKey(tenantId, networkId, hostname);
    const existing = this._peersByHost.get(hKey);
    if (existing && existing.sandboxId !== sandboxId) {
      throw new PolicyDeniedError(
        `Hostname '${hostname}.${this.domain}' is already registered in network '${networkId}'`,
        { tenantId, networkId, hostname }
      );
    }

    const ip = existing?.ip || this._allocateIp();
    const fqdn = `${hostname}.${this.domain}`;
    const peer = {
      sandboxId,
      tenantId,
      networkId,
      hostname,
      fqdn,
      ip,
      allowedPorts,
      vm: null,
    };

    this._peersById.set(sandboxId, peer);
    this._peersByIp.set(ip, peer);
    this._peersByHost.set(hKey, peer);

    return {
      peer: this._publicPeer(peer),
      netBackend: this.createNetBackend({ sandboxId, tenantId, networkId }),
    };
  }

  /**
   * Attach a running VM handle (supporting `connect(port)`) to an allocated peer.
   */
  attachVm(sandboxId, vmHandle) {
    const peer = this._peersById.get(sandboxId);
    if (peer) {
      peer.vm = vmHandle;
    }
  }

  /**
   * Detach the VM handle (e.g. during pause) while keeping IP/hostname reserved for resume.
   */
  detachVm(sandboxId) {
    const peer = this._peersById.get(sandboxId);
    if (peer) {
      peer.vm = null;
    }
  }

  /**
   * Permanently unregister a sandbox from the mesh (on kill).
   */
  releasePeer(sandboxId) {
    const peer = this._peersById.get(sandboxId);
    if (!peer) return;
    peer.vm = null;
    this._peersById.delete(sandboxId);
    this._peersByIp.delete(peer.ip);
    this._peersByHost.delete(this._hostKey(peer.tenantId, peer.networkId, peer.hostname));
  }

  /**
   * Look up a peer address from a caller's `(tenantId, networkId)` scope.
   */
  resolveName(caller, rawName) {
    const clean = String(rawName || "").trim().toLowerCase().replace(/\.$/, "");
    if (!clean) return [];
    const suffix = `.${this.domain}`;
    const shortName = clean.endsWith(suffix) ? clean.slice(0, -suffix.length) : clean;
    const peer = this._peersByHost.get(
      this._hostKey(caller.tenantId, caller.networkId, shortName)
    );
    return peer ? [peer.ip] : [];
  }

  /**
   * Authorize a connection from `caller` to `{ host, port }`.
   * Returns `{ allowed: true, target }` or `{ allowed: false, reason }`.
   */
  authorizeConnect(caller, host, port) {
    const target = this._peersByIp.get(host);
    if (!target) {
      return { allowed: false, reason: "UNKNOWN_HOST" };
    }
    if (target.tenantId !== caller.tenantId || target.networkId !== caller.networkId) {
      return { allowed: false, reason: "CROSS_NETWORK_DENIED" };
    }
    if (target.allowedPorts && !target.allowedPorts.includes(port)) {
      return { allowed: false, reason: "PORT_NOT_ALLOWED" };
    }
    if (!target.vm || typeof target.vm.connect !== "function") {
      return { allowed: false, reason: "TARGET_UNAVAILABLE" };
    }
    return { allowed: true, target };
  }

  /**
   * Build an `unkernel`-compatible NetBackend bound strictly to `caller`'s `(tenantId, networkId)`.
   */
  createNetBackend(caller) {
    const mesh = this;
    return {
      async lookup(name) {
        return mesh.resolveName(caller, name);
      },

      connect({ host, port }, ev) {
        const verdict = mesh.authorizeConnect(caller, host, port);
        mesh._audit({
          fromSandboxId: caller.sandboxId,
          tenantId: caller.tenantId,
          networkId: caller.networkId,
          dstHost: host,
          dstPort: port,
          toSandboxId: verdict.target?.sandboxId || null,
          decision: verdict.allowed ? "allow" : "deny",
          reason: verdict.allowed ? "OK" : verdict.reason,
        });

        let closed = false;
        let paused = false;
        let writer = null;
        let reader = null;
        let sock = null;
        const pendingWrites = [];
        let pendingEnd = false;

        const finish = (err = null) => {
          if (closed) return;
          closed = true;
          ev.onClose(err);
        };

        if (!verdict.allowed) {
          const err = Object.assign(new Error(`ECONNREFUSED (${verdict.reason})`), {
            code: "ECONNREFUSED",
          });
          queueMicrotask(() => finish(err));
          return {
            write() {},
            end() {},
            destroy() {
              closed = true;
            },
            pause() {},
            resume() {},
            get buffered() {
              return 0;
            },
          };
        }

        const targetVm = verdict.target.vm;

        const pumpRead = async () => {
          try {
            while (!closed && !paused) {
              const { done, value } = await reader.read();
              if (closed) break;
              if (done) {
                ev.onEnd();
                finish(null);
                break;
              }
              if (value && value.byteLength > 0) {
                ev.onData(value);
              }
            }
          } catch (err) {
            finish(err instanceof Error ? err : new Error(String(err)));
          }
        };

        (async () => {
          try {
            sock = await targetVm.connect(port);
            if (closed) {
              await sock.close().catch(() => {});
              return;
            }
            writer = sock.writable.getWriter();
            reader = sock.readable.getReader();
            ev.onConnect();

            while (pendingWrites.length > 0 && !closed) {
              const chunk = pendingWrites.shift();
              await writer.write(chunk);
              ev.onDrain();
            }
            if (pendingEnd && !closed) {
              await writer.close();
            }
            pumpRead();
          } catch (err) {
            finish(
              Object.assign(new Error(err?.message || "ECONNREFUSED"), {
                code: "ECONNREFUSED",
              })
            );
          }
        })();

        return {
          write(data) {
            if (closed) return;
            const copy = new Uint8Array(data);
            if (!writer) {
              pendingWrites.push(copy);
              return;
            }
            writer
              .write(copy)
              .then(() => {
                if (!closed) ev.onDrain();
              })
              .catch((err) => finish(err instanceof Error ? err : new Error(String(err))));
          },
          end() {
            if (closed) return;
            if (!writer) {
              pendingEnd = true;
              return;
            }
            writer.close().catch(() => {});
          },
          destroy() {
            closed = true;
            if (sock) {
              sock.close().catch(() => {});
            }
          },
          pause() {
            paused = true;
          },
          resume() {
            if (paused) {
              paused = false;
              if (reader) pumpRead();
            }
          },
          get buffered() {
            return pendingWrites.reduce((acc, chunk) => acc + chunk.byteLength, 0);
          },
        };
      },

      close() {},
    };
  }

  _publicPeer(peer) {
    return {
      sandboxId: peer.sandboxId,
      tenantId: peer.tenantId,
      networkId: peer.networkId,
      hostname: peer.hostname,
      fqdn: peer.fqdn,
      ip: peer.ip,
      allowedPorts: peer.allowedPorts,
      online: Boolean(peer.vm),
    };
  }

  listPeers(filter = {}) {
    const out = [];
    for (const peer of this._peersById.values()) {
      if (filter.tenantId && peer.tenantId !== filter.tenantId) continue;
      if (filter.networkId && peer.networkId !== filter.networkId) continue;
      out.push(this._publicPeer(peer));
    }
    return out;
  }

  _audit(entry) {
    this.auditLog.push({ timestamp: new Date().toISOString(), ...entry });
    if (this.auditLog.length > 1000) {
      this.auditLog.shift();
    }
  }
}

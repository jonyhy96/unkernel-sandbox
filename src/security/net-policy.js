import net from "node:net";
import { isPrivateOrBlockedIp } from "./ssrf.js";

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata.goog",
  "kubernetes.default.svc",
  "kubernetes.default.svc.cluster.local",
]);

function normalizeHost(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/^\[|\]$/g, "");
}

function isFakeIpBenchmarkRange(ip) {
  if (!net.isIPv4(ip)) return false;
  const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
  return parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
}

/**
 * Check if a hostname matches a domain rule (exact match or "*.example.com" wildcard).
 */
export function matchDomainRule(hostname, rule) {
  const host = normalizeHost(hostname);
  const pattern = normalizeHost(rule);
  if (!host || !pattern) return false;
  if (pattern === "*") return true;
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1); // ".example.com"
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return host === pattern || host.endsWith(`.${pattern}`);
}

export function isBlockedInternalHostname(hostname) {
  const host = normalizeHost(hostname);
  if (!host) return true;
  return (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".cluster.local")
  );
}

/**
 * Evaluate whether an outbound guest hostname is permitted by SSRF + denylist + allowlist rules.
 */
export function evaluateHostnamePolicy(rawHost, { allowlist = [], denylist = [] } = {}) {
  const host = normalizeHost(rawHost);
  if (!host) return { allowed: false, reason: "EMPTY_HOST" };

  if (isBlockedInternalHostname(host)) {
    return { allowed: false, reason: "INTERNAL_HOSTNAME_BLOCKED" };
  }
  if (net.isIP(host)) {
    if (isPrivateOrBlockedIp(host)) {
      return { allowed: false, reason: "PRIVATE_IP_BLOCKED" };
    }
    if (allowlist.length > 0 && !allowlist.some((r) => matchDomainRule(host, r))) {
      return { allowed: false, reason: "ALLOWLIST_DENIED" };
    }
    return { allowed: true, reason: "OK" };
  }
  if (denylist.some((r) => matchDomainRule(host, r))) {
    return { allowed: false, reason: "DENYLIST_BLOCKED" };
  }
  if (allowlist.length > 0 && !allowlist.some((r) => matchDomainRule(host, r))) {
    return { allowed: false, reason: "ALLOWLIST_DENIED" };
  }
  return { allowed: true, reason: "OK" };
}

/**
 * Evaluate whether a destination IPv4/IPv6 is allowed for guest internet egress.
 * Always blocks loopback, metadata (169.254.169.254 / 100.100.100.200), and RFC1918 private nets.
 * Permits 198.18.0.0/15 ONLY when resolved from a validated public `dnsName` (supports host TUN
 * fake-IP DNS such as Clash/Mihomo/Sing-Box without weakening SSRF defenses).
 */
export function isAllowedEgressIp(ip, { dnsName = null } = {}) {
  if (!ip || typeof ip !== "string") return false;
  if (!isPrivateOrBlockedIp(ip)) return true;
  if (dnsName && isFakeIpBenchmarkRange(ip) && !isBlockedInternalHostname(dnsName)) {
    return true;
  }
  return false;
}

function makeRefusedConn(ev, reason) {
  let closed = false;
  const err = Object.assign(new Error(`ECONNREFUSED (${reason})`), { code: "ECONNREFUSED" });
  queueMicrotask(() => {
    if (!closed) {
      closed = true;
      ev.onClose(err);
    }
  });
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

/**
 * Wrap an unkernel NetBackend (e.g. `directBackend()`) with kernel-NIC-level SSRF protection,
 * optional domain allowlist/denylist, and TLS SNI / HTTP Host inspection via `policyBackend`.
 */
export function createGuardedInternetBackend({
  inner,
  policyBackendFn = null,
  sandboxId = "unknown",
  allowlist = [],
  denylist = [],
  auditLog = null,
}) {
  const cleanAllow = (allowlist || []).map(normalizeHost).filter(Boolean);
  const cleanDeny = (denylist || []).map(normalizeHost).filter(Boolean);
  /** @type {Map<string, string>} last validated dnsName per resolved IP */
  const ipToDns = new Map();

  const recordAudit = (entry) => {
    if (!Array.isArray(auditLog)) return;
    auditLog.push({
      timestamp: new Date().toISOString(),
      layer: "nic",
      sandboxId,
      ...entry,
    });
    if (auditLog.length > 1000) auditLog.shift();
  };

  const baseGuarded = {
    async lookup(name) {
      const host = normalizeHost(name);
      const verdict = evaluateHostnamePolicy(host, {
        allowlist: cleanAllow,
        denylist: cleanDeny,
      });
      if (!verdict.allowed) {
        recordAudit({ transport: "dns", dnsName: host, decision: "deny", reason: verdict.reason });
        const err = new Error(`Blocked DNS lookup '${host}' (${verdict.reason})`);
        err.code = "ENOTFOUND";
        throw err;
      }

      const ips = await inner.lookup(host);
      const safeIps = [];
      for (const ip of ips || []) {
        if (isAllowedEgressIp(ip, { dnsName: host })) {
          safeIps.push(ip);
          ipToDns.set(ip, host);
        } else {
          recordAudit({
            transport: "dns",
            dnsName: host,
            host: ip,
            decision: "deny",
            reason: "SSRF_PRIVATE_IP_BLOCKED",
          });
        }
      }

      if (safeIps.length === 0) {
        const err = new Error(`No permitted public IPs for '${host}'`);
        err.code = "ENOTFOUND";
        throw err;
      }
      return safeIps;
    },

    connect(dest, ev) {
      const targetHost = normalizeHost(dest?.host);
      const dnsName = ipToDns.get(targetHost) || null;
      if (net.isIP(targetHost)) {
        if (!isAllowedEgressIp(targetHost, { dnsName })) {
          recordAudit({
            transport: "tcp",
            host: targetHost,
            port: dest?.port,
            dnsName,
            decision: "deny",
            reason: "SSRF_PRIVATE_IP_BLOCKED",
          });
          return makeRefusedConn(ev, "SSRF_PRIVATE_IP_BLOCKED");
        }
        if (cleanAllow.length > 0 && !dnsName) {
          recordAudit({
            transport: "tcp",
            host: targetHost,
            port: dest?.port,
            decision: "deny",
            reason: "DIRECT_IP_ALLOWLIST_DENIED",
          });
          return makeRefusedConn(ev, "DIRECT_IP_ALLOWLIST_DENIED");
        }
      } else {
        const verdict = evaluateHostnamePolicy(targetHost, {
          allowlist: cleanAllow,
          denylist: cleanDeny,
        });
        if (!verdict.allowed) {
          recordAudit({
            transport: "tcp",
            host: targetHost,
            port: dest?.port,
            decision: "deny",
            reason: verdict.reason,
          });
          return makeRefusedConn(ev, verdict.reason);
        }
      }
      return inner.connect(dest, ev);
    },

    ...(typeof inner.udp === "function"
      ? {
          udp(dest, ev) {
            const targetHost = normalizeHost(dest?.host);
            const dnsName = ipToDns.get(targetHost) || null;
            if (!isAllowedEgressIp(targetHost, { dnsName })) {
              recordAudit({
                transport: "udp",
                host: targetHost,
                port: dest?.port,
                dnsName,
                decision: "deny",
                reason: "SSRF_PRIVATE_IP_BLOCKED",
              });
              return null;
            }
            if (cleanAllow.length > 0 && !dnsName) {
              return null;
            }
            return inner.udp(dest, ev);
          },
        }
      : {}),

    close() {
      ipToDns.clear();
      if (typeof inner.close === "function") inner.close();
    },
  };

  // When allowlist/denylist rules are configured and unkernel's policyBackend is available,
  // also inspect TLS SNI (443) and HTTP Host (80) headers to prevent domain-fronting / IP bypass.
  if (typeof policyBackendFn === "function" && (cleanAllow.length > 0 || cleanDeny.length > 0)) {
    return policyBackendFn(
      baseGuarded,
      (info) => {
        const effectiveHost = info.name || info.dnsName || ipToDns.get(info.host) || info.host;
        const verdict = evaluateHostnamePolicy(effectiveHost, {
          allowlist: cleanAllow,
          denylist: cleanDeny,
        });
        if (!verdict.allowed) {
          recordAudit({
            transport: info.transport,
            host: info.host,
            port: info.port,
            dnsName: info.dnsName || null,
            sniffedName: info.name || null,
            decision: "deny",
            reason: verdict.reason,
          });
          return false;
        }
        return true;
      },
      { sniff: { 443: "tls", 80: "http" } }
    );
  }

  return baseGuarded;
}

/**
 * Compose an optional SandboxMesh NetBackend (for `*.mesh` / `10.88.x.x` sandbox-to-sandbox TCP)
 * with an optional guarded Internet NetBackend (for public internet access).
 */
export function composeNetBackends({
  meshBackend = null,
  internetBackend = null,
  meshDomain = "mesh",
  meshIpPrefix = "10.88.",
}) {
  if (meshBackend && !internetBackend) return meshBackend;
  if (!meshBackend && internetBackend) return internetBackend;
  if (!meshBackend && !internetBackend) return null;

  const meshSuffix = `.${normalizeHost(meshDomain)}`;

  return {
    async lookup(name) {
      const clean = normalizeHost(name);
      const meshIps = await meshBackend.lookup(clean).catch(() => []);
      if (Array.isArray(meshIps) && meshIps.length > 0) {
        return meshIps;
      }
      if (clean.endsWith(meshSuffix)) {
        const err = new Error(`Mesh peer '${clean}' not found`);
        err.code = "ENOTFOUND";
        throw err;
      }
      return internetBackend.lookup(clean);
    },

    connect(dest, ev) {
      const host = normalizeHost(dest?.host);
      if (host.startsWith(meshIpPrefix)) {
        return meshBackend.connect(dest, ev);
      }
      return internetBackend.connect(dest, ev);
    },

    ...(typeof internetBackend.udp === "function"
      ? {
          udp(dest, ev) {
            const host = normalizeHost(dest?.host);
            if (host.startsWith(meshIpPrefix)) return null;
            return internetBackend.udp(dest, ev);
          },
        }
      : {}),

    close() {
      meshBackend.close?.();
      internetBackend.close?.();
    },
  };
}

/**
 * Mutable NetBackend delegate used by WarmPool so pre-warmed VMs boot with `eth0` ready
 * while remaining completely isolated until acquired and bound to a sandbox's real policy.
 */
export class SwitchableNetBackend {
  constructor(initialTarget = null) {
    this._target = initialTarget;
  }

  setTarget(nextTarget) {
    this._target = nextTarget || null;
  }

  async lookup(name) {
    if (!this._target || typeof this._target.lookup !== "function") {
      const err = new Error("Network disabled");
      err.code = "ENOTFOUND";
      throw err;
    }
    return this._target.lookup(name);
  }

  connect(dest, ev) {
    if (!this._target || typeof this._target.connect !== "function") {
      return makeRefusedConn(ev, "NETWORK_DISABLED");
    }
    return this._target.connect(dest, ev);
  }

  udp(dest, ev) {
    if (!this._target || typeof this._target.udp !== "function") {
      return null;
    }
    return this._target.udp(dest, ev);
  }

  close() {
    if (this._target && typeof this._target.close === "function") {
      this._target.close();
    }
    this._target = null;
  }
}

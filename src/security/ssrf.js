import dns from "node:dns/promises";
import net from "node:net";
import { PolicyDeniedError } from "../core/errors.js";

function ipv4ToInt(ip) {
  const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return null;
  }
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function inCidr4(ipInt, cidrBase, prefixLen) {
  const baseInt = ipv4ToInt(cidrBase);
  if (baseInt === null || ipInt === null) return false;
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

const BLOCKED_V4_CIDRS = [
  ["0.0.0.0", 8],         // Current network
  ["10.0.0.0", 8],        // RFC1918 private
  ["100.64.0.0", 10],     // CGNAT & Alibaba Cloud metadata (100.100.100.200)
  ["127.0.0.0", 8],       // Loopback
  ["169.254.0.0", 16],    // Link-local & AWS/GCP/Azure metadata (169.254.169.254)
  ["172.16.0.0", 12],     // RFC1918 private
  ["192.0.0.0", 24],      // IETF protocol assignments
  ["192.0.2.0", 24],      // TEST-NET-1
  ["192.168.0.0", 16],    // RFC1918 private
  ["198.18.0.0", 15],     // Benchmarking
  ["224.0.0.0", 4],       // Multicast
  ["240.0.0.0", 4],       // Reserved / broadcast
];

/**
 * Determine whether an IPv4 or IPv6 address belongs to a private, loopback,
 * link-local, metadata, or otherwise non-public range.
 * @param {string} rawIp
 */
export function isPrivateOrBlockedIp(rawIp) {
  if (!rawIp || typeof rawIp !== "string") return true;
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];

  if (net.isIPv4(ip)) {
    const ipInt = ipv4ToInt(ip);
    return BLOCKED_V4_CIDRS.some(([base, prefix]) => inCidr4(ipInt, base, prefix));
  }

  if (net.isIPv6(ip)) {
    // Handle IPv4-mapped IPv6 addresses like ::ffff:169.254.169.254 or ::ffff:7f00:1
    if (ip.startsWith("::ffff:")) {
      const tail = ip.slice(7);
      if (net.isIPv4(tail)) {
        return isPrivateOrBlockedIp(tail);
      }
      // Hex form ::ffff:a9fe:a9fe
      const hexParts = tail.split(":");
      if (hexParts.length === 2) {
        const hi = Number.parseInt(hexParts[0], 16);
        const lo = Number.parseInt(hexParts[1], 16);
        if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
          const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
          return isPrivateOrBlockedIp(v4);
        }
      }
    }
    if (ip === "::" || ip === "::1") return true;
    // Unique local (fc00::/7 -> fc.. / fd..), link-local (fe80::/10), multicast (ff00::/8)
    if (
      ip.startsWith("fc") ||
      ip.startsWith("fd") ||
      ip.startsWith("fe8") ||
      ip.startsWith("fe9") ||
      ip.startsWith("fea") ||
      ip.startsWith("feb") ||
      ip.startsWith("ff")
    ) {
      return true;
    }
    return false;
  }

  // Unrecognized IP format -> fail closed
  return true;
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata.goog",
  "kubernetes.default.svc",
  "kubernetes.default.svc.cluster.local",
]);

/**
 * Validate URL protocol, hostname, and DNS-resolved IP addresses against SSRF attacks.
 * @param {string} rawUrl
 * @param {object} [options]
 */
export async function assertSafeUrl(rawUrl, options = {}) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new PolicyDeniedError(`Invalid URL: '${rawUrl}'`, { url: rawUrl });
  }

  const allowedProtocols = options.allowedProtocols || ["https:", "http:"];
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new PolicyDeniedError(`Blocked URL protocol '${parsed.protocol}'`, {
      protocol: parsed.protocol,
    });
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".cluster.local")
  ) {
    throw new PolicyDeniedError(`Blocked internal hostname '${host}'`, { host });
  }

  if (net.isIP(host)) {
    if (isPrivateOrBlockedIp(host)) {
      throw new PolicyDeniedError(`Blocked SSRF target IP '${host}'`, { ip: host });
    }
    return { url: parsed, resolvedIps: [host] };
  }

  const resolver =
    options.lookup ||
    (async (hostname) => {
      const records = await dns.lookup(hostname, { all: true });
      return records.map((r) => r.address);
    });

  let ips;
  try {
    ips = await resolver(host);
  } catch (err) {
    throw new PolicyDeniedError(`DNS resolution failed for '${host}': ${err.message}`, {
      host,
    });
  }

  if (!Array.isArray(ips) || ips.length === 0) {
    throw new PolicyDeniedError(`DNS returned no addresses for '${host}'`, { host });
  }

  for (const ip of ips) {
    if (isPrivateOrBlockedIp(ip)) {
      throw new PolicyDeniedError(
        `SSRF protection blocked '${host}' resolving to private/internal IP '${ip}'`,
        { host, ip }
      );
    }
  }

  return { url: parsed, resolvedIps: ips };
}

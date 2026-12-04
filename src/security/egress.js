import { PolicyDeniedError } from "../core/errors.js";
import { assertSafeUrl } from "./ssrf.js";
import { CredentialVault } from "./vault.js";

function matchDomain(hostname, pattern) {
  const host = hostname.toLowerCase();
  const pat = pattern.toLowerCase();
  if (pat === "*") return true;
  if (pat.startsWith("*.")) {
    const suffix = pat.slice(1);
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return host === pat;
}

/**
 * Zero-trust Host Egress Policy Broker.
 * Mediates outbound HTTP requests from sandboxes with:
 * - FQDN allowlist / denylist
 * - Post-DNS SSRF protection (blocks private IPs, K8s internal DNS, cloud metadata, unsafe 3xx redirects)
 * - Scoped Credential Vault injection
 * - Response size limits & structured audit logs
 */
export class EgressBroker {
  /**
   * @param {object} [options]
   * @param {string[]} [options.allowlist] - Default allowed FQDNs (empty = deny all unless overridden)
   * @param {string[]} [options.denylist]
   * @param {number} [options.maxResponseBytes]
   * @param {number} [options.maxRedirects]
   * @param {CredentialVault} [options.vault]
   * @param {Function} [options.fetchImpl]
   * @param {Function} [options.lookup]
   */
  constructor(options = {}) {
    this.allowlist = options.allowlist || [];
    this.denylist = options.denylist || [];
    this.maxResponseBytes = options.maxResponseBytes ?? 5 * 1024 * 1024;
    this.maxRedirects = options.maxRedirects ?? 3;
    this.vault = options.vault || new CredentialVault();
    this._fetch = options.fetchImpl || globalThis.fetch;
    this._lookup = options.lookup;
    /** @type {Array<object>} */
    this.auditLog = [];
  }

  _checkDomainPolicy(hostname, policyOverride = null) {
    const deny = policyOverride?.denylist ?? this.denylist;
    if (deny.some((pat) => matchDomain(hostname, pat))) {
      throw new PolicyDeniedError(`Domain '${hostname}' is explicitly denied by egress policy`, {
        hostname,
      });
    }

    const allow = policyOverride?.allowlist ?? this.allowlist;
    if (!allow || allow.length === 0) {
      throw new PolicyDeniedError(
        `Outbound egress is deny-by-default; domain '${hostname}' is not in allowlist`,
        { hostname }
      );
    }

    if (!allow.some((pat) => matchDomain(hostname, pat))) {
      throw new PolicyDeniedError(`Domain '${hostname}' is not in egress allowlist`, {
        hostname,
      });
    }
  }

  /**
   * Perform a policy-enforced outbound HTTP request on behalf of a sandbox.
   */
  async fetch(rawUrl, init = {}, context = {}) {
    const startedAt = Date.now();
    let currentUrl = rawUrl;
    let redirects = 0;

    while (true) {
      let parsed;
      try {
        parsed = new URL(currentUrl);
      } catch {
        throw new PolicyDeniedError(`Invalid URL '${currentUrl}'`);
      }

      this._checkDomainPolicy(parsed.hostname, context.policy);
      await assertSafeUrl(currentUrl, { lookup: this._lookup });

      const { headers, injectedSecrets } = this.vault.injectHeaders(
        parsed,
        init.headers || {}
      );

      const response = await this._fetch(currentUrl, {
        ...init,
        headers,
        redirect: "manual",
      });

      // Handle 3xx redirects safely by re-validating every hop against SSRF & allowlist
      if (
        response.status >= 300 &&
        response.status < 400 &&
        response.headers?.get?.("location")
      ) {
        if (redirects >= this.maxRedirects) {
          throw new PolicyDeniedError(`Exceeded max redirects (${this.maxRedirects})`, {
            url: currentUrl,
          });
        }
        const location = response.headers.get("location");
        currentUrl = new URL(location, currentUrl).toString();
        redirects++;
        continue;
      }

      const { text: rawText, byteLen } = await readResponseBounded(response, this.maxResponseBytes);

      this._recordAudit({
        sandboxId: context.sandboxId || "unknown",
        method: init.method || "GET",
        url: parsed.origin + parsed.pathname,
        status: response.status,
        injectedSecrets,
        bytes: byteLen,
        durationMs: Date.now() - startedAt,
        decision: "allow",
      });

      return {
        status: response.status,
        headers:
          typeof response.headers?.entries === "function"
            ? Object.fromEntries(response.headers.entries())
            : {},
        body: rawText,
      };
    }
  }

  _recordAudit(entry) {
    this.auditLog.push({ timestamp: new Date().toISOString(), ...entry });
    if (this.auditLog.length > 1000) {
      this.auditLog.shift();
    }
  }
}

async function readResponseBounded(response, maxBytes) {
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new PolicyDeniedError(
              `Response size exceeds limit (${maxBytes} bytes)`,
              { maxResponseBytes: maxBytes }
            );
          }
          chunks.push(Buffer.from(value));
        }
      }
      return { text: Buffer.concat(chunks).toString("utf8"), byteLen: total };
    } finally {
      reader.releaseLock();
    }
  }

  const text = await response.text();
  const byteLen = Buffer.byteLength(text, "utf8");
  if (byteLen > maxBytes) {
    throw new PolicyDeniedError(
      `Response size (${byteLen} bytes) exceeds limit (${maxBytes} bytes)`,
      { byteLen, maxResponseBytes: maxBytes }
    );
  }
  return { text, byteLen };
}

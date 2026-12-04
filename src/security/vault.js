import { PolicyDeniedError } from "../core/errors.js";

const PLACEHOLDER_RE = /__SECRET_([A-Z0-9_]+)__/g;

function matchesHostPattern(hostname, pattern) {
  const host = hostname.toLowerCase();
  const pat = pattern.toLowerCase();
  if (pat === "*") return true;
  if (pat.startsWith("*.")) {
    const suffix = pat.slice(1); // ".example.com"
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return host === pat;
}

/**
 * Host-side Zero-Credential Vault.
 * Real secrets never enter the Wasm guest memory. The guest sends placeholders
 * like `__SECRET_GITHUB_TOKEN__`, and the host replaces them ONLY when the target
 * URL matches the secret's authorized host & path rules.
 */
export class CredentialVault {
  constructor() {
    /** @type {Map<string, { value: string, allowedHosts: string[], allowedPaths?: string[] }>} */
    this._secrets = new Map();
  }

  /**
   * Register a scoped secret.
   * @param {string} name - Uppercase identifier, e.g. "GITHUB_TOKEN"
   * @param {{ value: string, allowedHosts: string[], allowedPaths?: string[] }} spec
   */
  set(name, spec) {
    const key = String(name).toUpperCase();
    if (!spec || typeof spec.value !== "string" || !Array.isArray(spec.allowedHosts)) {
      throw new Error(`Invalid secret specification for '${key}'`);
    }
    this._secrets.set(key, {
      value: spec.value,
      allowedHosts: spec.allowedHosts,
      allowedPaths: spec.allowedPaths || ["/"],
    });
  }

  delete(name) {
    return this._secrets.delete(String(name).toUpperCase());
  }

  listNames() {
    return Array.from(this._secrets.keys());
  }

  /**
   * Inspect headers for secret placeholders and inject real values only for authorized origins.
   * Throws PolicyDeniedError if a sandbox attempts to exfiltrate a secret placeholder to an unauthorized host.
   *
   * @param {URL|string} targetUrl
   * @param {Record<string, string>} headers
   */
  injectHeaders(targetUrl, headers = {}) {
    const url = typeof targetUrl === "string" ? new URL(targetUrl) : targetUrl;
    const output = {};
    const injectedSecrets = [];

    for (const [headerName, headerVal] of Object.entries(headers)) {
      const raw = String(headerVal);
      const replaced = raw.replace(PLACEHOLDER_RE, (_match, secretName) => {
        const entry = this._secrets.get(secretName);
        if (!entry) {
          throw new PolicyDeniedError(`Unknown secret placeholder '__SECRET_${secretName}__'`, {
            secretName,
          });
        }

        const hostAllowed = entry.allowedHosts.some((pat) =>
          matchesHostPattern(url.hostname, pat)
        );
        const pathAllowed = entry.allowedPaths.some((prefix) =>
          url.pathname.startsWith(prefix)
        );

        if (!hostAllowed || !pathAllowed) {
          throw new PolicyDeniedError(
            `Secret '${secretName}' is not authorized for '${url.origin}${url.pathname}'`,
            { secretName, host: url.hostname, path: url.pathname }
          );
        }

        injectedSecrets.push(secretName);
        return entry.value;
      });
      output[headerName] = replaced;
    }

    return { headers: output, injectedSecrets };
  }
}

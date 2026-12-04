/**
 * Zero-dependency JS/TS Client SDK aligned with OpenSandbox ergonomics.
 *
 * Example:
 * ```js
 * const sandbox = await Sandbox.create({ baseUrl: "http://127.0.0.1:8080", image: "alpine" });
 * const res = await sandbox.commands.run("uname -a");
 * await sandbox.files.write("/workspace/hello.txt", "hello");
 * await sandbox.kill();
 * ```
 */
export class Sandbox {
  constructor({ id, baseUrl, apiKey = null, info = null, fetchImpl = globalThis.fetch }) {
    this.id = id;
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.apiKey = apiKey;
    this.info = info;
    this._fetch = fetchImpl;

    this.commands = {
      run: (command, opts = {}) =>
        this._request("POST", `/v1/sandboxes/${encodeURIComponent(this.id)}/commands`, {
          command,
          ...opts,
        }),
    };

    this.files = {
      write: (filePath, content) =>
        this._request("POST", `/v1/sandboxes/${encodeURIComponent(this.id)}/files/write`, {
          path: filePath,
          content,
        }),
      read: async (filePath) => {
        const res = await this._request(
          "GET",
          `/v1/sandboxes/${encodeURIComponent(this.id)}/files/read?path=${encodeURIComponent(filePath)}`
        );
        return res.content;
      },
      list: async (dirPath = "/workspace") => {
        const res = await this._request(
          "GET",
          `/v1/sandboxes/${encodeURIComponent(this.id)}/files/list?path=${encodeURIComponent(dirPath)}`
        );
        return res.entries;
      },
    };

    this.agent = {
      runTurn: (prompt, opts = {}) =>
        this._request("POST", `/v1/sandboxes/${encodeURIComponent(this.id)}/turns`, {
          prompt,
          ...opts,
        }),
    };
  }

  static async create(options = {}) {
    const baseUrl = (options.baseUrl || process.env.UNKERNEL_SANDBOX_URL || "http://127.0.0.1:8080").replace(/\/$/, "");
    const apiKey = options.apiKey || process.env.UNKERNEL_SANDBOX_API_KEY || null;
    const fetchImpl = options.fetchImpl || globalThis.fetch;

    const headers = { "content-type": "application/json" };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;

    const { baseUrl: _b, apiKey: _k, fetchImpl: _f, ...spec } = options;
    const res = await fetchImpl(`${baseUrl}/v1/sandboxes`, {
      method: "POST",
      headers,
      body: JSON.stringify(spec),
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data?.error?.message || `Failed to create sandbox (${res.status})`);
    }
    return new Sandbox({ id: data.id, baseUrl, apiKey, info: data, fetchImpl });
  }

  static async connect(id, options = {}) {
    const baseUrl = (options.baseUrl || process.env.UNKERNEL_SANDBOX_URL || "http://127.0.0.1:8080").replace(/\/$/, "");
    const apiKey = options.apiKey || process.env.UNKERNEL_SANDBOX_API_KEY || null;
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const sbx = new Sandbox({ id, baseUrl, apiKey, fetchImpl });
    sbx.info = await sbx.refresh();
    return sbx;
  }

  async _request(method, path, body = undefined) {
    const headers = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;

    const res = await this._fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json();
    if (!res.ok) {
      const err = new Error(data?.error?.message || `Sandbox API error (${res.status})`);
      err.code = data?.error?.code;
      err.statusCode = res.status;
      throw err;
    }
    return data;
  }

  async refresh() {
    this.info = await this._request("GET", `/v1/sandboxes/${encodeURIComponent(this.id)}`);
    return this.info;
  }

  async pause() {
    this.info = await this._request("POST", `/v1/sandboxes/${encodeURIComponent(this.id)}/pause`);
    return this.info;
  }

  async resume() {
    this.info = await this._request("POST", `/v1/sandboxes/${encodeURIComponent(this.id)}/resume`);
    return this.info;
  }

  async kill() {
    return this._request("DELETE", `/v1/sandboxes/${encodeURIComponent(this.id)}`);
  }

  async previewFetch(port, reqPath = "/") {
    const headers = {};
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    const cleanPath = reqPath.startsWith("/") ? reqPath : `/${reqPath}`;
    return this._fetch(
      `${this.baseUrl}/v1/sandboxes/${encodeURIComponent(this.id)}/preview/${port}${cleanPath}`,
      { headers }
    );
  }
}

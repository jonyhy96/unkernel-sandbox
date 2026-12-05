/**
 * Zero-dependency JS/TS Client SDK aligned with OpenSandbox ergonomics.
 *
 * Example:
 * ```js
 * const sandbox = await Sandbox.create({ baseUrl: "http://127.0.0.1:8080", image: "alpine" });
 * const res = await sandbox.commands.run("uname -a");
 * await sandbox.files.write("hello.txt", "hello");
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
      stream: (command, opts = {}) => this._streamCommand(command, opts),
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
      list: async (dirPath = ".") => {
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

  async logs(opts = {}) {
    const qs = opts.tail ? `?tail=${encodeURIComponent(String(opts.tail))}` : "";
    return this._request("GET", `/v1/sandboxes/${encodeURIComponent(this.id)}/logs${qs}`);
  }

  async _streamCommand(command, opts = {}) {
    const {
      args,
      cwd,
      user,
      env,
      input,
      timeoutMs,
      signal,
      onInit,
      onStdout,
      onStderr,
      onExit,
      onError,
    } = opts;

    const headers = {
      "content-type": "application/json",
      accept: "text/event-stream",
    };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;

    const body = {
      command,
      ...(args !== undefined ? { args } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(user !== undefined ? { user } : {}),
      ...(env !== undefined ? { env } : {}),
      ...(input !== undefined ? { input } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };

    const res = await this._fetch(
      `${this.baseUrl}/v1/sandboxes/${encodeURIComponent(this.id)}/commands`,
      {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      }
    );

    if (!res.ok) {
      let data = null;
      try {
        data = await res.json();
      } catch {
        // ignore
      }
      const err = new Error(data?.error?.message || `Sandbox stream API error (${res.status})`);
      err.code = data?.error?.code;
      err.statusCode = res.status;
      throw err;
    }

    let pid = null;
    let stdout = "";
    let stderr = "";
    let exitInfo = { exitCode: 0, kind: "exit", signal: null, timedOut: false, durationMs: 0 };

    const handleFrame = (rawFrame) => {
      let eventName = "message";
      const dataLines = [];
      for (const rawLine of rawFrame.split(/\r?\n/)) {
        if (!rawLine || rawLine.startsWith(":")) continue;
        if (rawLine.startsWith("event:")) {
          eventName = rawLine.slice(6).trim();
        } else if (rawLine.startsWith("data:")) {
          dataLines.push(rawLine.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) return;
      let payload;
      try {
        payload = JSON.parse(dataLines.join("\n"));
      } catch {
        return;
      }

      if (eventName === "init") {
        pid = payload.pid ?? null;
        if (onInit) onInit(payload);
      } else if (eventName === "stdout") {
        const text = payload.text || "";
        stdout += text;
        if (onStdout) onStdout(text, payload);
      } else if (eventName === "stderr") {
        const text = payload.text || "";
        stderr += text;
        if (onStderr) onStderr(text, payload);
      } else if (eventName === "exit") {
        exitInfo = payload;
        if (onExit) onExit(payload);
      } else if (eventName === "error") {
        if (onError) onError(payload);
      }
    };

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let splitIdx;
        while ((splitIdx = buffer.search(/\r?\n\r?\n/)) !== -1) {
          const frame = buffer.slice(0, splitIdx);
          const sepLen = buffer.slice(splitIdx).startsWith("\r\n\r\n") ? 4 : 2;
          buffer = buffer.slice(splitIdx + sepLen);
          if (frame.trim()) handleFrame(frame);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) handleFrame(buffer);
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }

    return {
      pid,
      stdout,
      stderr,
      ...exitInfo,
    };
  }

  /**
   * Build the WebSocket URL for attaching an interactive PTY terminal to this sandbox.
   */
  ptyUrl(opts = {}) {
    const wsBase = this.baseUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
    const url = new URL(`${wsBase}/v1/sandboxes/${encodeURIComponent(this.id)}/pty`);
    if (opts.cols !== undefined) url.searchParams.set("cols", String(opts.cols));
    if (opts.rows !== undefined) url.searchParams.set("rows", String(opts.rows));
    if (opts.cwd) url.searchParams.set("cwd", opts.cwd);
    if (opts.user) url.searchParams.set("user", opts.user);
    if (opts.term) url.searchParams.set("term", opts.term);
    if (opts.command) url.searchParams.set("command", opts.command);
    if (opts.detachable) url.searchParams.set("detachable", "true");
    if (opts.sessionId) url.searchParams.set("sessionId", opts.sessionId);
    if (this.apiKey && opts.includeToken !== false) {
      url.searchParams.set("token", this.apiKey);
    }
    return url.toString();
  }

  /**
   * Open an interactive full-duplex PTY session over WebSocket (requires global WebSocket,
   * built into browsers and Node.js 22+).
   */
  connectPty(opts = {}) {
    const WsImpl = opts.WebSocketImpl || globalThis.WebSocket;
    if (typeof WsImpl !== "function") {
      throw new Error("Global WebSocket is unavailable in this runtime; pass opts.WebSocketImpl");
    }
    const url = this.ptyUrl(opts);
    const ws = new WsImpl(url);
    ws.binaryType = "arraybuffer";

    const dataHandlers = new Set();
    const exitHandlers = new Set();
    const decoder = new TextDecoder();

    let resolveReady;
    let rejectReady;
    const ready = new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    let settledReady = false;

    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        if (msg.type === "ready" && !settledReady) {
          settledReady = true;
          resolveReady(msg);
        } else if (msg.type === "exit") {
          for (const fn of exitHandlers) fn(msg);
        }
      } else {
        const bytes =
          event.data instanceof ArrayBuffer
            ? new Uint8Array(event.data)
            : new Uint8Array(event.data);
        const text = decoder.decode(bytes, { stream: true });
        for (const fn of dataHandlers) fn(bytes, text);
      }
    });

    ws.addEventListener("error", () => {
      if (!settledReady) {
        settledReady = true;
        rejectReady(new Error("WebSocket PTY connection failed"));
      }
    });

    ws.addEventListener("close", (ev) => {
      if (!settledReady) {
        settledReady = true;
        rejectReady(new Error(`WebSocket PTY closed before ready (code=${ev.code})`));
      }
    });

    return {
      ws,
      ready,
      write(data) {
        if (typeof data === "string") {
          ws.send(JSON.stringify({ type: "input", data }));
        } else {
          ws.send(data);
        }
      },
      resize(cols, rows) {
        ws.send(JSON.stringify({ type: "resize", cols, rows }));
      },
      signal(signal = "SIGINT") {
        ws.send(JSON.stringify({ type: "signal", signal }));
      },
      close(code = 1000, reason = "client close") {
        ws.close(code, reason);
      },
      onData(fn) {
        dataHandlers.add(fn);
        return () => dataHandlers.delete(fn);
      },
      onExit(fn) {
        exitHandlers.add(fn);
        return () => exitHandlers.delete(fn);
      },
    };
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

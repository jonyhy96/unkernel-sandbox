import { timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { PolicyDeniedError, SandboxError } from "../core/errors.js";
import { McpServer } from "../mcp/server.js";
import { renderPlaygroundHtml } from "./playground.js";
import { acceptWebSocketUpgrade, rejectUpgrade } from "./ws.js";

const require = createRequire(import.meta.url);
const XTERM_ASSET_SPECS = {
  "/assets/xterm/xterm.js": {
    specifier: "@xterm/xterm/lib/xterm.js",
    contentType: "application/javascript; charset=utf-8",
  },
  "/assets/xterm/xterm.css": {
    specifier: "@xterm/xterm/css/xterm.css",
    contentType: "text/css; charset=utf-8",
  },
  "/assets/xterm/addon-fit.js": {
    specifier: "@xterm/addon-fit/lib/addon-fit.js",
    contentType: "application/javascript; charset=utf-8",
  },
};

const xtermAssetCache = new Map();
function getXtermAsset(pathname) {
  if (!Object.prototype.hasOwnProperty.call(XTERM_ASSET_SPECS, pathname)) return null;
  if (xtermAssetCache.has(pathname)) return xtermAssetCache.get(pathname);
  const spec = XTERM_ASSET_SPECS[pathname];
  try {
    const filePath = require.resolve(spec.specifier);
    const body = fs.readFileSync(filePath);
    const asset = { body, contentType: spec.contentType };
    xtermAssetCache.set(pathname, asset);
    return asset;
  } catch {
    return null;
  }
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 10 * 1024 * 1024;
const SSE_HEARTBEAT_MS = 15_000;
const MIN_COLS = 10;
const MAX_COLS = 500;
const MIN_ROWS = 4;
const MAX_ROWS = 200;

function clampInt(raw, fallback, min, max) {
  const n = Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}
const STRIPPED_PREVIEW_HEADERS = new Set([
  "set-cookie",
  "transfer-encoding",
  "content-length",
  "connection",
  "content-security-policy",
]);

function verifyBearerToken(authHeader, expectedKey) {
  const expected = `Bearer ${expectedKey}`;
  const a = Buffer.from(String(authHeader || ""), "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function sanitizePreviewHeaders(rawHeaders) {
  const safe = {};
  if (rawHeaders && typeof rawHeaders.entries === "function") {
    for (const [k, v] of rawHeaders.entries()) {
      if (!STRIPPED_PREVIEW_HEADERS.has(k.toLowerCase())) safe[k] = v;
    }
  } else if (rawHeaders && typeof rawHeaders === "object") {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (!STRIPPED_PREVIEW_HEADERS.has(k.toLowerCase())) safe[k] = v;
    }
  }
  if (!Object.keys(safe).some((k) => k.toLowerCase() === "content-type")) {
    safe["content-type"] = "text/plain; charset=utf-8";
  }
  // Isolate previewed content into an opaque null origin while still allowing scripts & forms
  safe["content-security-policy"] = "sandbox allow-scripts allow-forms";
  safe["x-content-type-options"] = "nosniff";
  return safe;
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw new SandboxError("Request body exceeds 2MB limit", "PAYLOAD_TOO_LARGE", 413);
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new SandboxError("Invalid JSON request body", "INVALID_JSON", 400);
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * Create an OpenSandbox-compatible HTTP Control Plane & Data Plane server.
 *
 * Routes:
 * - GET    /healthz
 * - GET    /v1/stats
 * - POST   /v1/sandboxes
 * - GET    /v1/sandboxes
 * - GET    /v1/sandboxes/:id
 * - DELETE /v1/sandboxes/:id
 * - POST   /v1/sandboxes/:id/pause
 * - POST   /v1/sandboxes/:id/resume
 * - POST   /v1/sandboxes/:id/commands             (JSON or SSE via Accept: text/event-stream)
 * - GET    /v1/sandboxes/:id/logs                 (Entrypoint stdout/stderr logs; JSON or SSE via ?follow=true)
 * - GET    /v1/sandboxes/:id/pty                  (WebSocket Upgrade: full-duplex Linux PTY)
 * - POST   /v1/sandboxes/:id/files/write
 * - GET    /v1/sandboxes/:id/files/read?path=...
 * - GET    /v1/sandboxes/:id/files/list?path=...
 * - POST   /v1/sandboxes/:id/turns                (JSON or SSE via Accept: text/event-stream)
 * - POST   /v1/sandboxes/:id/egress/fetch
 * - ALL    /v1/sandboxes/:id/preview/:port/*
 */
export function createSandboxServer({
  manager,
  agentRuntime = null,
  egressBroker = null,
  apiKey = null,
}) {
  const mcpServer = new McpServer({ manager });
  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method || "GET";
      const parsedUrl = new URL(req.url || "/", "http://localhost");
      const pathname = parsedUrl.pathname;

      if (pathname === "/healthz" && method === "GET") {
        return sendJson(res, 200, { status: "ok", backend: manager.backend.name });
      }

      if ((pathname === "/" || pathname === "/playground") && method === "GET") {
        const html = renderPlaygroundHtml();
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-length": Buffer.byteLength(html),
        });
        res.end(html);
        return;
      }

      if (method === "GET" && pathname.startsWith("/assets/xterm/")) {
        const asset = getXtermAsset(pathname);
        if (!asset) {
          return sendJson(res, 404, {
            error: { code: "ASSET_NOT_FOUND", message: `Asset ${pathname} not found` },
          });
        }
        res.writeHead(200, {
          "content-type": asset.contentType,
          "content-length": asset.body.length,
          "cache-control": "public, max-age=86400",
        });
        res.end(asset.body);
        return;
      }

      // Optional bearer token auth for all /v1/* and /mcp endpoints (constant-time)
      if (apiKey) {
        if (!verifyBearerToken(req.headers.authorization, apiKey)) {
          return sendJson(res, 401, {
            error: { code: "UNAUTHORIZED", message: "Missing or invalid Bearer token" },
          });
        }
      }

      if (pathname === "/mcp" && method === "POST") {
        const body = await readJsonBody(req);
        const reply = await mcpServer.handleMessage(body);
        if (reply === null) {
          res.writeHead(202);
          res.end();
          return;
        }
        return sendJson(res, 200, reply);
      }

      if (pathname === "/v1/stats" && method === "GET") {
        return sendJson(res, 200, {
          ...manager.stats(),
          defaultInternet: manager.defaultInternet,
          meshPeers: manager.mesh ? manager.mesh.listPeers().length : 0,
          egressAllowlist: egressBroker ? egressBroker.allowlist : [],
          llmMode: agentRuntime?.llmProxy?.apiKey
            ? "upstream"
            : agentRuntime?.llmProxy?._handler
              ? "custom"
              : "unconfigured",
          authRequired: Boolean(apiKey),
        });
      }

      if (pathname === "/v1/mesh" && method === "GET") {
        const tenantId = parsedUrl.searchParams.get("tenantId") || undefined;
        const networkId = parsedUrl.searchParams.get("networkId") || undefined;
        return sendJson(res, 200, {
          domain: manager.mesh.domain,
          peers: manager.mesh.listPeers({ tenantId, networkId }),
          auditLog: manager.mesh.auditLog.slice(-50),
        });
      }

      if (pathname === "/v1/sandboxes" && method === "POST") {
        const body = await readJsonBody(req);
        // Strictly sanitize HTTP mounts: only relative string subpaths resolved via MountGuard are allowed
        if (body.mounts !== undefined) {
          if (!body.mounts || typeof body.mounts !== "object" || Array.isArray(body.mounts)) {
            throw new SandboxError("Field 'mounts' must be a key-value map", "INVALID_ARGUMENT", 400);
          }
          const entries = Object.entries(body.mounts);
          if (entries.length > 0 && !manager.mountGuard) {
            throw new PolicyDeniedError(
              "Host mounts are disabled on this server (configure --s3-fuse-dir to enable tenant-confined mounts)"
            );
          }
          for (const [guestPath, mountSpec] of entries) {
            if (!guestPath.startsWith("/") || guestPath.includes("..")) {
              throw new PolicyDeniedError(`Invalid guest mount path '${guestPath}'`, { guestPath });
            }
            const isStringSubpath = typeof mountSpec === "string";
            const isSubpathObj =
              mountSpec &&
              typeof mountSpec === "object" &&
              !Array.isArray(mountSpec) &&
              typeof mountSpec.subpath === "string" &&
              !("hostPath" in mountSpec);
            if (!isStringSubpath && !isSubpathObj) {
              throw new PolicyDeniedError(
                "HTTP API only allows relative string subpaths or { subpath, readOnly } in 'mounts'; hostPath mounts are forbidden",
                { guestPath }
              );
            }
          }
        }
        const created = await manager.create(body);
        return sendJson(res, 201, created);
      }

      if (pathname === "/v1/sandboxes" && method === "GET") {
        const tenantId = parsedUrl.searchParams.get("tenantId") || undefined;
        const status = parsedUrl.searchParams.get("status") || undefined;
        return sendJson(res, 200, { sandboxes: manager.list({ tenantId, status }) });
      }

      // Preview tunnel: /v1/sandboxes/:id/preview/:port/...
      const previewMatch = pathname.match(/^\/v1\/sandboxes\/([^/]+)\/preview\/(\d+)(\/.*)?$/);
      if (previewMatch) {
        const [, rawId, portStr, subPath = "/"] = previewMatch;
        const id = decodeURIComponent(rawId);
        const port = Number.parseInt(portStr, 10);
        if (port < 1 || port > 65535) {
          throw new SandboxError(`Invalid preview port '${portStr}'`, "INVALID_ARGUMENT", 400);
        }
        const upstream = await manager.previewFetch(id, port, subPath + parsedUrl.search, {
          method,
        });
        const text = await upstream.text();
        if (Buffer.byteLength(text, "utf8") > MAX_PREVIEW_BYTES) {
          throw new SandboxError("Preview response exceeds 10MB limit", "PAYLOAD_TOO_LARGE", 413);
        }
        const safeHeaders = sanitizePreviewHeaders(upstream.headers);
        safeHeaders["content-length"] = Buffer.byteLength(text, "utf8");
        res.writeHead(upstream.status || 200, safeHeaders);
        res.end(text);
        return;
      }

      // Sandbox-scoped routes: /v1/sandboxes/:id[/:action[/:sub]]
      const sbxMatch = pathname.match(/^\/v1\/sandboxes\/([^/]+)(?:\/(.*))?$/);
      if (sbxMatch) {
        const id = decodeURIComponent(sbxMatch[1]);
        const rest = sbxMatch[2] || "";

        if (!rest && method === "GET") {
          return sendJson(res, 200, manager.get(id));
        }
        if (!rest && method === "DELETE") {
          return sendJson(res, 200, await manager.kill(id));
        }
        if (rest === "pause" && method === "POST") {
          return sendJson(res, 200, await manager.pause(id));
        }
        if (rest === "resume" && method === "POST") {
          return sendJson(res, 200, await manager.resume(id));
        }
        if (rest === "logs" && method === "GET") {
          const tailRaw = parsedUrl.searchParams.get("tail");
          const tail = tailRaw ? Number.parseInt(tailRaw, 10) : undefined;
          const follow =
            parsedUrl.searchParams.get("follow") === "true" ||
            parsedUrl.searchParams.get("follow") === "1" ||
            (req.headers.accept || "").includes("text/event-stream");

          const snapshot = manager.getLogs(id, { tail });
          if (!follow) {
            return sendJson(res, 200, snapshot);
          }

          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
            "x-accel-buffering": "no",
          });
          const sendEntry = (entry) => {
            if (res.writableEnded || res.destroyed) return;
            res.write(`event: ${entry.stream}\ndata: ${JSON.stringify(entry)}\n\n`);
          };
          for (const entry of snapshot.entries) {
            sendEntry(entry);
          }
          const unsub = manager.subscribeLogs(id, sendEntry);
          const hb = setInterval(() => {
            if (!res.writableEnded && !res.destroyed) res.write(": ping\n\n");
          }, SSE_HEARTBEAT_MS);
          if (typeof hb.unref === "function") hb.unref();
          res.on("close", () => {
            unsub();
            clearInterval(hb);
          });
          return;
        }
        if (rest === "commands" && method === "POST") {
          const body = await readJsonBody(req);
          if (!body.command || typeof body.command !== "string") {
            throw new SandboxError("Field 'command' is required", "INVALID_ARGUMENT", 400);
          }
          const wantsSse = (req.headers.accept || "").includes("text/event-stream");
          if (wantsSse) {
            const sbxInfo = manager.get(id);
            if (sbxInfo.status !== "running") {
              throw new SandboxError(
                `Sandbox '${id}' is '${sbxInfo.status}'; resume it before executing commands`,
                "INVALID_SANDBOX_STATE",
                409
              );
            }
            const startedAt = Date.now();
            const timeoutMs =
              typeof body.timeoutMs === "number" && body.timeoutMs > 0
                ? Math.min(body.timeoutMs, 600_000)
                : 30_000;
            const proc = await manager.spawnStream(id, body.command, {
              args: body.args,
              cwd: body.cwd,
              user: body.user,
              env: body.env,
              input: body.input,
            });

            res.writeHead(200, {
              "content-type": "text/event-stream; charset=utf-8",
              "cache-control": "no-cache, no-transform",
              connection: "keep-alive",
              "x-accel-buffering": "no",
            });

            let finished = false;
            let timedOut = false;
            let clientAborted = false;

            const sendEvent = (event, data) => {
              if (res.writableEnded || res.destroyed) return;
              res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
            };

            const heartbeat = setInterval(() => {
              if (!res.writableEnded && !res.destroyed) {
                res.write(": ping\n\n");
              }
            }, SSE_HEARTBEAT_MS);
            if (typeof heartbeat.unref === "function") heartbeat.unref();

            const timer = setTimeout(() => {
              if (finished) return;
              timedOut = true;
              sendEvent("error", {
                code: "COMMAND_TIMEOUT",
                message: `Command exceeded timeout of ${timeoutMs}ms`,
              });
              try {
                proc.kill("SIGKILL");
              } catch {
                // ignore
              }
              proc.close().catch(() => {});
            }, timeoutMs);
            if (typeof timer.unref === "function") timer.unref();

            res.on("close", () => {
              if (!finished && !res.writableEnded) {
                clientAborted = true;
                try {
                  proc.kill("SIGKILL");
                } catch {
                  // ignore
                }
                proc.close().catch(() => {});
              }
            });

            sendEvent("init", {
              pid: proc.pid ?? null,
              command: body.command,
              args: body.args || [],
              startedAt,
            });

            const pumpStream = async (readable, eventName) => {
              if (!readable) return;
              const reader = readable.getReader();
              const decoder = new TextDecoder();
              try {
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  if (value && value.length > 0) {
                    const text = decoder.decode(value, { stream: true });
                    if (text) {
                      sendEvent(eventName, { text, timestamp: Date.now() });
                    }
                  }
                }
                const tail = decoder.decode();
                if (tail) {
                  sendEvent(eventName, { text: tail, timestamp: Date.now() });
                }
              } catch {
                // Stream cancelled on abort/timeout
              } finally {
                try {
                  reader.releaseLock();
                } catch {
                  // ignore
                }
              }
            };

            try {
              const [, , endInfo] = await Promise.all([
                pumpStream(proc.stdout, "stdout"),
                pumpStream(proc.stderr, "stderr"),
                proc.ended,
              ]);
              finished = true;
              const endKind = endInfo?.type || endInfo?.kind || "exit";
              const exitCode =
                endKind === "exit"
                  ? (endInfo?.code ?? 0)
                  : timedOut
                    ? 124
                    : 128;
              if (!clientAborted) {
                sendEvent("exit", {
                  exitCode,
                  kind: endKind,
                  signal: endKind === "signal" ? (endInfo?.signal ?? null) : null,
                  timedOut,
                  durationMs: Date.now() - startedAt,
                });
              }
            } catch (err) {
              finished = true;
              if (!clientAborted) {
                sendEvent("error", {
                  code: err?.code || "COMMAND_STREAM_ERROR",
                  message: err?.message || String(err),
                });
              }
            } finally {
              finished = true;
              clearInterval(heartbeat);
              clearTimeout(timer);
              if (!res.writableEnded && !res.destroyed) {
                res.end();
              }
            }
            return;
          }

          const result = await manager.exec(id, body.command, {
            args: body.args,
            cwd: body.cwd,
            user: body.user,
            env: body.env,
            input: body.input,
            timeoutMs: body.timeoutMs,
          });
          return sendJson(res, 200, result);
        }
        if (rest === "files/write" && method === "POST") {
          const body = await readJsonBody(req);
          if (!body.path) {
            throw new SandboxError("Field 'path' is required", "INVALID_ARGUMENT", 400);
          }
          const result = await manager.writeFile(id, body.path, body.content ?? "");
          return sendJson(res, 200, result);
        }
        if (rest === "files/read" && method === "GET") {
          const targetPath = parsedUrl.searchParams.get("path");
          if (!targetPath) {
            throw new SandboxError("Query parameter 'path' is required", "INVALID_ARGUMENT", 400);
          }
          const content = await manager.readFile(id, targetPath);
          return sendJson(res, 200, { path: targetPath, content });
        }
        if (rest === "files/list" && method === "GET") {
          const dirPath = parsedUrl.searchParams.get("path") || ".";
          const entries = await manager.listFiles(id, dirPath);
          return sendJson(res, 200, { path: dirPath, entries });
        }
        if (rest === "egress/fetch" && method === "POST") {
          if (!egressBroker) {
            throw new SandboxError("Egress broker is not enabled", "EGRESS_DISABLED", 403);
          }
          const sandboxPolicy = manager.getEgressPolicy(id);
          const body = await readJsonBody(req);
          if (!body.url) {
            throw new SandboxError("Field 'url' is required", "INVALID_ARGUMENT", 400);
          }
          const result = await egressBroker.fetch(
            body.url,
            { method: body.method || "GET", headers: body.headers || {}, body: body.body },
            { sandboxId: id, ...(sandboxPolicy ? { policy: sandboxPolicy } : {}) }
          );
          return sendJson(res, 200, result);
        }
        if (rest === "turns" && method === "POST") {
          if (!agentRuntime) {
            throw new SandboxError("Agent runtime is not configured on this server", "AGENT_DISABLED", 501);
          }
          const body = await readJsonBody(req);
          if (!body.prompt) {
            throw new SandboxError("Field 'prompt' is required", "INVALID_ARGUMENT", 400);
          }

          const wantsSse = (req.headers.accept || "").includes("text/event-stream");
          if (wantsSse) {
            // Validate sandbox state before opening SSE stream so 404/409 return proper HTTP status
            const sbxInfo = manager.get(id);
            if (sbxInfo.status !== "running") {
              throw new SandboxError(
                `Sandbox '${id}' is '${sbxInfo.status}'; resume it before running an agent turn`,
                "INVALID_SANDBOX_STATE",
                409
              );
            }
            res.writeHead(200, {
              "content-type": "text/event-stream; charset=utf-8",
              "cache-control": "no-cache",
              connection: "keep-alive",
            });
            try {
              const turn = await agentRuntime.runTurn(id, body.prompt, {
                model: body.model,
                maxSteps: body.maxSteps,
                onEvent: (ev) => {
                  res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
                },
              });
              res.write(
                `event: result\ndata: ${JSON.stringify({ answer: turn.answer, steps: turn.steps, usage: turn.usage })}\n\n`
              );
            } catch (err) {
              res.write(
                `event: error\ndata: ${JSON.stringify({
                  code: err?.code || "AGENT_ERROR",
                  message: err?.message || String(err),
                })}\n\n`
              );
            } finally {
              res.end();
            }
            return;
          }

          const turn = await agentRuntime.runTurn(id, body.prompt, {
            model: body.model,
            maxSteps: body.maxSteps,
          });
          return sendJson(res, 200, turn);
        }
      }

      return sendJson(res, 404, {
        error: { code: "NOT_FOUND", message: `Route ${method} ${pathname} not found` },
      });
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof SandboxError) {
        return sendJson(res, err.statusCode, err.toJSON());
      }
      return sendJson(res, 500, {
        error: { code: "INTERNAL_ERROR", message: err?.message || "Unexpected server error" },
      });
    }
  });

  // WebSocket Upgrade: interactive full-duplex PTY terminal
  // GET /v1/sandboxes/:id/pty?cols=80&rows=24&cwd=...&user=...&term=...&command=...&detachable=false&sessionId=...&token=...
  server.on("upgrade", async (req, socket, head) => {
    try {
      const parsedUrl = new URL(req.url || "/", "http://localhost");
      const match = parsedUrl.pathname.match(/^\/v1\/sandboxes\/([^/]+)\/pty$/);
      if (!match) {
        return rejectUpgrade(socket, 404, `WebSocket route ${parsedUrl.pathname} not found`);
      }

      if (apiKey) {
        const tokenParam = parsedUrl.searchParams.get("token");
        const headerOk = verifyBearerToken(req.headers.authorization, apiKey);
        const queryOk = tokenParam ? verifyBearerToken(`Bearer ${tokenParam}`, apiKey) : false;
        if (!headerOk && !queryOk) {
          return rejectUpgrade(socket, 401, "Missing or invalid Bearer token");
        }
      }

      const id = decodeURIComponent(match[1]);
      let sbxInfo;
      try {
        sbxInfo = manager.get(id);
      } catch (err) {
        return rejectUpgrade(socket, err?.statusCode || 404, err?.message || `Sandbox '${id}' not found`);
      }
      if (sbxInfo.status !== "running") {
        return rejectUpgrade(
          socket,
          409,
          `Sandbox '${id}' is '${sbxInfo.status}'; resume it before opening a PTY`
        );
      }

      const cols = clampInt(parsedUrl.searchParams.get("cols"), 80, MIN_COLS, MAX_COLS);
      const rows = clampInt(parsedUrl.searchParams.get("rows"), 24, MIN_ROWS, MAX_ROWS);
      const cwd = parsedUrl.searchParams.get("cwd") || undefined;
      const user = parsedUrl.searchParams.get("user") || undefined;
      const term = parsedUrl.searchParams.get("term") || "xterm-256color";
      const command = parsedUrl.searchParams.get("command") || undefined;
      const detachable =
        parsedUrl.searchParams.get("detachable") === "true" ||
        parsedUrl.searchParams.get("detachable") === "1";
      const sessionId = parsedUrl.searchParams.get("sessionId") || undefined;

      let pty;
      try {
        pty = sessionId
          ? await manager.attachPty(id, sessionId, { cols, rows })
          : await manager.spawnPty(id, { command, cols, rows, cwd, user, term, detachable });
      } catch (err) {
        return rejectUpgrade(socket, err?.statusCode || 500, err?.message || "Failed to spawn PTY");
      }

      const ws = acceptWebSocketUpgrade(req, socket, head);
      if (!ws) {
        if (!detachable) pty.close().catch(() => {});
        return;
      }

      ws.on("error", () => {});

      const ptsLabel =
        typeof pty.pts === "number" ? `/dev/pts/${pty.pts}` : (pty.pts ?? null);

      ws.sendText(
        JSON.stringify({
          type: "ready",
          pid: pty.pid ?? null,
          pts: ptsLabel,
          cols: pty.cols ?? cols,
          rows: pty.rows ?? rows,
          sessionId: pty.sessionId ?? null,
          detachable: Boolean(detachable || sessionId),
        })
      );

      let ptyExited = false;
      let writeChain = Promise.resolve();
      const enqueueWrite = (data) => {
        writeChain = writeChain
          .then(() => pty.write(data))
          .catch(() => {});
      };

      ws.on("message", ({ isBinary, data }) => {
        if (ptyExited) return;
        if (isBinary) {
          enqueueWrite(data);
          return;
        }
        try {
          const msg = JSON.parse(data);
          if (msg && typeof msg === "object") {
            if (msg.type === "input" && typeof msg.data === "string") {
              enqueueWrite(msg.data);
              return;
            }
            if (msg.type === "resize") {
              const nextCols = clampInt(msg.cols, cols, MIN_COLS, MAX_COLS);
              const nextRows = clampInt(msg.rows, rows, MIN_ROWS, MAX_ROWS);
              pty.resize(nextCols, nextRows);
              return;
            }
            if (msg.type === "signal") {
              pty.kill(msg.signal || "SIGINT");
              return;
            }
            if (msg.type === "ping") {
              ws.sendText(JSON.stringify({ type: "pong", ts: Date.now() }));
              return;
            }
          }
        } catch {
          // Treat plain non-JSON text frames as raw terminal input
        }
        enqueueWrite(data);
      });

      const outputReader = pty.output ? pty.output.getReader() : null;
      if (outputReader) {
        (async () => {
          try {
            while (true) {
              const { done, value } = await outputReader.read();
              if (done || ws.closed) break;
              if (value && value.length > 0) {
                ws.sendBinary(value);
              }
            }
          } catch {
            // Cancelled on close
          } finally {
            try {
              outputReader.releaseLock();
            } catch {
              // ignore
            }
          }
        })();
      }

      pty.ended
        .then((endInfo) => {
          ptyExited = true;
          if (!ws.closed) {
            const endKind = endInfo?.type || endInfo?.kind || "exit";
            ws.sendText(
              JSON.stringify({
                type: "exit",
                kind: endKind,
                code: endKind === "exit" ? (endInfo?.code ?? 0) : null,
                signal: endKind === "signal" ? (endInfo?.signal ?? null) : null,
              })
            );
            ws.close(1000, "pty ended");
          }
        })
        .catch(() => {
          ptyExited = true;
          if (!ws.closed) ws.close(1011, "pty error");
        });

      ws.on("close", () => {
        if (outputReader) {
          outputReader.cancel().catch(() => {});
        }
        if (!ptyExited && !detachable && !sessionId) {
          pty.close().catch(() => {});
        }
      });
    } catch (err) {
      if (!socket.destroyed) {
        rejectUpgrade(socket, 500, err?.message || "Unexpected WebSocket upgrade error");
      }
    }
  });

  return server;
}

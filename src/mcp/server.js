import readline from "node:readline";
import { Sandbox } from "../sdk/client.js";

const PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = {
  name: "unkernel-sandbox",
  version: "0.1.0",
};

export const MCP_TOOLS = [
  {
    name: "sandbox_create",
    description:
      "Boot a new isolated unkernel WebAssembly Linux sandbox (zero /dev/kvm). Optionally attach to a zero-trust SandboxMesh network.",
    inputSchema: {
      type: "object",
      properties: {
        image: {
          type: "string",
          description:
            "Base Linux image: built-in ('alpine', 'debian', 'base') or any linux/arm64 OCI image (e.g. 'alpine:3.20', 'python:3.12-alpine', 'ghcr.io/org/app:v1'). Default: 'alpine'.",
        },
        memoryMiB: { type: "number", description: "Guest RAM limit in MiB (default: 128)." },
        cpus: { type: "number", description: "Guest vCPU count (default: 1)." },
        tenantId: { type: "string", description: "Tenant isolation identifier (default: 'default')." },
        internet: {
          type: "boolean",
          description: "Enable SSRF-guarded guest internet access via eth0 (default: true).",
        },
        entrypoint: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional startup command overriding OCI image ENTRYPOINT (K8s command / OpenSandbox entrypoint semantics). Defaults to the OCI image's ENTRYPOINT + CMD.",
        },
        cmd: {
          type: "array",
          items: { type: "string" },
          description: "Optional startup arguments overriding OCI image CMD.",
        },
        env: {
          type: "object",
          description: "Optional environment variables merged with OCI image Config.Env.",
        },
        mounts: {
          type: "object",
          description:
            "Optional 9p directory mounts mapped to relative tenant subpaths under the server's --s3-fuse-dir (e.g. { '/mnt/data': 'datasets' } or { '/mnt/data': { subpath: 'datasets', readOnly: true } }).",
        },
        network: {
          type: "object",
          description: "Optional opt-in SandboxMesh virtual TCP network.",
          properties: {
            id: { type: "string", description: "Virtual network ID (same tenant+id peers can talk)." },
            hostname: { type: "string", description: "Virtual DNS hostname (<hostname>.mesh)." },
            allowedPorts: {
              type: "array",
              items: { type: "number" },
              description: "Optional ingress TCP port allowlist.",
            },
          },
          required: ["id"],
        },
      },
    },
  },
  {
    name: "sandbox_list",
    description: "List active and paused sandboxes.",
    inputSchema: {
      type: "object",
      properties: {
        tenantId: { type: "string" },
        status: { type: "string", enum: ["running", "paused"] },
      },
    },
  },
  {
    name: "sandbox_exec",
    description: "Execute a Linux command inside a running unkernel sandbox.",
    inputSchema: {
      type: "object",
      properties: {
        sandboxId: { type: "string", description: "Target sandbox ID." },
        command: { type: "string", description: "Shell command to execute." },
        cwd: { type: "string", description: "Optional working directory (default: image native home)." },
        user: { type: "string", description: "Optional guest user name or uid (default: image native user)." },
        timeoutMs: { type: "number", description: "Execution timeout in ms (default: 30000)." },
      },
      required: ["sandboxId", "command"],
    },
  },
  {
    name: "sandbox_read_file",
    description: "Read a UTF-8 file from inside a running sandbox.",
    inputSchema: {
      type: "object",
      properties: {
        sandboxId: { type: "string" },
        path: { type: "string", description: "Absolute or relative guest path." },
      },
      required: ["sandboxId", "path"],
    },
  },
  {
    name: "sandbox_write_file",
    description: "Write UTF-8 content to a file inside a running sandbox.",
    inputSchema: {
      type: "object",
      properties: {
        sandboxId: { type: "string" },
        path: { type: "string", description: "Absolute or relative guest path." },
        content: { type: "string", description: "UTF-8 file content." },
      },
      required: ["sandboxId", "path", "content"],
    },
  },
  {
    name: "sandbox_list_files",
    description: "List files and directories inside a running sandbox.",
    inputSchema: {
      type: "object",
      properties: {
        sandboxId: { type: "string" },
        path: { type: "string", description: "Directory path (default: '.')." },
      },
      required: ["sandboxId"],
    },
  },
  {
    name: "sandbox_pause",
    description: "Snapshot guest memory/CPU state and release RAM (Scale-to-Zero).",
    inputSchema: {
      type: "object",
      properties: {
        sandboxId: { type: "string" },
      },
      required: ["sandboxId"],
    },
  },
  {
    name: "sandbox_resume",
    description: "Resume a paused sandbox from its saved snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        sandboxId: { type: "string" },
      },
      required: ["sandboxId"],
    },
  },
  {
    name: "sandbox_kill",
    description: "Terminate and clean up a sandbox and its mesh registration.",
    inputSchema: {
      type: "object",
      properties: {
        sandboxId: { type: "string" },
      },
      required: ["sandboxId"],
    },
  },
];

/**
 * Create a lightweight remote adapter that implements the subset of SandboxManager
 * needed by MCP tools over HTTP (for `usbx mcp --url http://unkernel-sandbox.svc`).
 */
export function createRemoteManagerAdapter({ baseUrl, apiKey = null, fetchImpl = globalThis.fetch }) {
  const cleanUrl = baseUrl.replace(/\/$/, "");
  const headers = (withJson = false) => ({
    ...(withJson ? { "content-type": "application/json" } : {}),
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  });

  return {
    async create(spec) {
      const sbx = await Sandbox.create({ ...spec, baseUrl: cleanUrl, apiKey, fetchImpl });
      return sbx.info;
    },
    async list(filter = {}) {
      const qs = new URLSearchParams();
      if (filter.tenantId) qs.set("tenantId", filter.tenantId);
      if (filter.status) qs.set("status", filter.status);
      const q = qs.toString();
      const res = await fetchImpl(`${cleanUrl}/v1/sandboxes${q ? `?${q}` : ""}`, {
        headers: headers(false),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
      return data.sandboxes;
    },
    async exec(sandboxId, command, opts) {
      const sbx = new Sandbox({ id: sandboxId, baseUrl: cleanUrl, apiKey, fetchImpl });
      return sbx.commands.run(command, opts);
    },
    async readFile(sandboxId, filePath) {
      const sbx = new Sandbox({ id: sandboxId, baseUrl: cleanUrl, apiKey, fetchImpl });
      return sbx.files.read(filePath);
    },
    async writeFile(sandboxId, filePath, content) {
      const sbx = new Sandbox({ id: sandboxId, baseUrl: cleanUrl, apiKey, fetchImpl });
      return sbx.files.write(filePath, content);
    },
    async listFiles(sandboxId, dirPath) {
      const sbx = new Sandbox({ id: sandboxId, baseUrl: cleanUrl, apiKey, fetchImpl });
      return sbx.files.list(dirPath);
    },
    async pause(sandboxId) {
      const sbx = new Sandbox({ id: sandboxId, baseUrl: cleanUrl, apiKey, fetchImpl });
      return sbx.pause();
    },
    async resume(sandboxId) {
      const sbx = new Sandbox({ id: sandboxId, baseUrl: cleanUrl, apiKey, fetchImpl });
      return sbx.resume();
    },
    async kill(sandboxId) {
      const sbx = new Sandbox({ id: sandboxId, baseUrl: cleanUrl, apiKey, fetchImpl });
      return sbx.kill();
    },
  };
}

/**
 * Zero-dependency MCP (Model Context Protocol) JSON-RPC 2.0 handler.
 * Works seamlessly over both stdio (`usbx mcp`) and HTTP (`POST /mcp`).
 */
export class McpServer {
  /**
   * @param {{ manager: object }} options
   */
  constructor({ manager }) {
    if (!manager) throw new Error("McpServer requires a SandboxManager or remote adapter");
    this.manager = manager;
  }

  async _callTool(name, args = {}) {
    switch (name) {
      case "sandbox_create":
        return this.manager.create({
          image: args.image,
          memoryMiB: args.memoryMiB,
          cpus: args.cpus,
          tenantId: args.tenantId,
          network: args.network,
        });
      case "sandbox_list":
        return { sandboxes: await this.manager.list({ tenantId: args.tenantId, status: args.status }) };
      case "sandbox_exec":
        return this.manager.exec(args.sandboxId, args.command, {
          cwd: args.cwd,
          user: args.user,
          timeoutMs: args.timeoutMs,
        });
      case "sandbox_read_file":
        return {
          path: args.path,
          content: await this.manager.readFile(args.sandboxId, args.path),
        };
      case "sandbox_write_file":
        return this.manager.writeFile(args.sandboxId, args.path, args.content ?? "");
      case "sandbox_list_files":
        return {
          path: args.path || ".",
          entries: await this.manager.listFiles(args.sandboxId, args.path || "."),
        };
      case "sandbox_pause":
        return this.manager.pause(args.sandboxId);
      case "sandbox_resume":
        return this.manager.resume(args.sandboxId);
      case "sandbox_kill":
        return this.manager.kill(args.sandboxId);
      default:
        throw new Error(`Unknown MCP tool '${name}'`);
    }
  }

  /**
   * Handle a single JSON-RPC 2.0 request object.
   * Returns a JSON-RPC response object, or `null` for notifications.
   */
  async handleMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return {
        jsonrpc: "2.0",
        id: msg?.id ?? null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
      };
    }

    const { id, method, params } = msg;
    const isNotification = id === undefined;

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return null;
    }

    try {
      let result;
      switch (method) {
        case "initialize":
          result = {
            protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
          };
          break;
        case "ping":
          result = {};
          break;
        case "tools/list":
          result = { tools: MCP_TOOLS };
          break;
        case "tools/call": {
          const toolName = params?.name;
          const toolArgs = params?.arguments || {};
          try {
            const output = await this._callTool(toolName, toolArgs);
            result = {
              content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
              isError: false,
            };
          } catch (err) {
            result = {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      error: {
                        code: err?.code || "TOOL_ERROR",
                        message: err?.message || String(err),
                      },
                    },
                    null,
                    2
                  ),
                },
              ],
              isError: true,
            };
          }
          break;
        }
        default:
          if (isNotification) return null;
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
          };
      }

      if (isNotification) return null;
      return { jsonrpc: "2.0", id, result };
    } catch (err) {
      if (isNotification) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: err?.message || "Internal error" },
      };
    }
  }

  /**
   * Serve MCP over stdio (newline-delimited JSON-RPC 2.0).
   */
  serveStdio(input = process.stdin, output = process.stdout) {
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    rl.on("line", async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        output.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          }) + "\n"
        );
        return;
      }
      const reply = await this.handleMessage(parsed);
      if (reply !== null) {
        output.write(JSON.stringify(reply) + "\n");
      }
    });
    return rl;
  }
}

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import {
  createRemoteManagerAdapter,
  createSandboxServer,
  McpServer,
  MockBackend,
  SandboxManager,
} from "../src/index.js";

describe("MCP Server: stdio & HTTP /mcp JSON-RPC 2.0", () => {
  it("handles initialize, tools/list, and full sandbox lifecycle over stdio transport", async () => {
    const manager = new SandboxManager({ backend: new MockBackend() });
    const mcp = new McpServer({ manager });
    const input = new PassThrough();
    const output = new PassThrough();

    const replies = [];
    output.on("data", (chunk) => {
      for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
        replies.push(JSON.parse(line));
      }
    });

    const rl = mcp.serveStdio(input, output);
    const sendAndWait = async (msg) => {
      const expectedCount = replies.length + 1;
      input.write(JSON.stringify(msg) + "\n");
      for (let i = 0; i < 100 && replies.length < expectedCount; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      return replies[replies.length - 1];
    };

    try {
      const init = await sendAndWait({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
      assert.equal(init.result.serverInfo.name, "unkernel-sandbox");

      const list = await sendAndWait({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      const toolNames = list.result.tools.map((t) => t.name);
      assert.ok(toolNames.includes("sandbox_create"));
      assert.ok(toolNames.includes("sandbox_exec"));
      assert.ok(toolNames.includes("sandbox_kill"));

      const created = await sendAndWait({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "sandbox_create", arguments: { image: "alpine" } },
      });
      assert.equal(created.result.isError, false);
      const sbx = JSON.parse(created.result.content[0].text);
      assert.equal(sbx.status, "running");

      const execRes = await sendAndWait({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "sandbox_exec",
          arguments: { sandboxId: sbx.id, command: "echo hello-mcp > msg.txt && cat msg.txt" },
        },
      });
      const execData = JSON.parse(execRes.result.content[0].text);
      assert.equal(execData.stdout.trim(), "hello-mcp");

      const killed = await sendAndWait({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "sandbox_kill", arguments: { sandboxId: sbx.id } },
      });
      assert.equal(JSON.parse(killed.result.content[0].text).status, "stopped");
    } finally {
      rl.close();
      await manager.close();
    }
  });

  it("exposes POST /mcp over HTTP and supports remote MCP adapter proxying", async () => {
    const manager = new SandboxManager({ backend: new MockBackend() });
    const server = createSandboxServer({ manager, apiKey: "mcp-secret" });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Direct HTTP POST /mcp
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer mcp-secret",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.id, 10);
      assert.equal(body.result.tools.length, 9);

      // Notification returns 202 Accepted
      const notif = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer mcp-secret",
        },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });
      assert.equal(notif.status, 202);

      // Remote adapter (simulating `usbx mcp --url http://unkernel-sandbox.svc`)
      const remoteMcp = new McpServer({
        manager: createRemoteManagerAdapter({ baseUrl, apiKey: "mcp-secret" }),
      });
      const created = await remoteMcp.handleMessage({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "sandbox_create", arguments: { image: "alpine" } },
      });
      const sbx = JSON.parse(created.result.content[0].text);
      assert.equal(sbx.status, "running");

      const killed = await remoteMcp.handleMessage({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "sandbox_kill", arguments: { sandboxId: sbx.id } },
      });
      assert.equal(JSON.parse(killed.result.content[0].text).status, "stopped");
    } finally {
      server.close();
      await manager.close();
    }
  });
});

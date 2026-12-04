import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AgentRuntime,
  createSandboxServer,
  EgressBroker,
  LlmProxy,
  MockBackend,
  Sandbox,
  SandboxManager,
} from "../src/index.js";

describe("Server & SDK: OpenSandbox-compatible HTTP + SSE integration", () => {
  it("supports full Sandbox SDK lifecycle, preview tunnel, auth, and SSE agent turns", async () => {
    const manager = new SandboxManager({ backend: new MockBackend() });
    const llmProxy = new LlmProxy({
      handler: async () => ({
        content: "Agent ready inside unkernel!",
        toolCalls: [],
        usage: { promptTokens: 10, completionTokens: 8, totalTokens: 18 },
      }),
    });
    const egressBroker = new EgressBroker({ allowlist: [] });
    const agentRuntime = new AgentRuntime({ manager, llmProxy, egressBroker });

    const server = createSandboxServer({
      manager,
      agentRuntime,
      egressBroker,
      apiKey: "test-secret-token",
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Unauthenticated request rejected
      const unauth = await fetch(`${baseUrl}/v1/sandboxes`);
      assert.equal(unauth.status, 401);

      // Arbitrary hostPath mount injection via HTTP API must be rejected (403 POLICY_DENIED)
      const pwnMount = await fetch(`${baseUrl}/v1/sandboxes`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-secret-token",
        },
        body: JSON.stringify({
          image: "alpine",
          mounts: { "/mnt/pwn": { hostPath: "/proc/self", readOnly: false } },
        }),
      });
      assert.equal(pwnMount.status, 403);
      const pwnBody = await pwnMount.json();
      assert.equal(pwnBody.error.code, "POLICY_DENIED");

      // Healthz & Web Playground stay accessible for probes and interactive UI
      const health = await (await fetch(`${baseUrl}/healthz`)).json();
      assert.equal(health.status, "ok");

      const playgroundRes = await fetch(`${baseUrl}/playground`);
      assert.equal(playgroundRes.status, 200);
      assert.match(playgroundRes.headers.get("content-type") || "", /text\/html/);
      const playgroundHtml = await playgroundRes.text();
      assert.match(playgroundHtml, /unkernel-sandbox — Web Playground/);
      assert.match(playgroundHtml, /Egress &amp; SSRF Policy Tester/);
      // Ensure inline <script> has valid JavaScript syntax (catches escaping regressions)
      const scriptMatch = playgroundHtml.match(/<script>([\s\S]*?)<\/script>/);
      assert.ok(scriptMatch, "Expected inline <script> block in Playground HTML");
      assert.doesNotThrow(() => new Function(scriptMatch[1]));

      // Create via Client SDK
      const sbx = await Sandbox.create({
        baseUrl,
        apiKey: "test-secret-token",
        image: "alpine",
      });
      assert.equal(sbx.info.status, "running");

      // Commands & Files
      await sbx.files.write("/workspace/app.txt", "hello world");
      assert.equal(await sbx.files.read("/workspace/app.txt"), "hello world");
      const entries = await sbx.files.list("/workspace");
      assert.ok(entries.some((e) => e.name === "app.txt"));

      const cmd = await sbx.commands.run("cat /workspace/app.txt");
      assert.equal(cmd.stdout, "hello world");

      // Preview tunnel over AF_VSOCK with sandboxed CSP & nosniff headers
      const preview = await sbx.previewFetch(3000, "/status");
      assert.equal(preview.status, 200);
      assert.match(preview.headers.get("content-security-policy") || "", /sandbox/);
      assert.equal(preview.headers.get("x-content-type-options"), "nosniff");
      const previewBody = await preview.json();
      assert.equal(previewBody.port, 3000);
      assert.equal(previewBody.path, "/status");

      // Egress fetch against non-existent sandbox must return 404
      const badEgress = await fetch(`${baseUrl}/v1/sandboxes/sbx_missing/egress/fetch`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-secret-token",
        },
        body: JSON.stringify({ url: "https://example.com" }),
      });
      assert.equal(badEgress.status, 404);

      // Agent Turn via SDK (JSON)
      const turn = await sbx.agent.runTurn("Say hi");
      assert.equal(turn.answer, "Agent ready inside unkernel!");

      // Agent Turn via SSE streaming
      const sseRes = await fetch(`${baseUrl}/v1/sandboxes/${sbx.id}/turns`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          authorization: "Bearer test-secret-token",
        },
        body: JSON.stringify({ prompt: "Stream hi" }),
      });
      const sseText = await sseRes.text();
      assert.match(sseText, /event: turn\.start/);
      assert.match(sseText, /event: result/);

      // Pause & Resume
      await sbx.pause();
      assert.equal(sbx.info.status, "paused");
      await sbx.resume();
      assert.equal(sbx.info.status, "running");

      // Cleanup
      const killed = await sbx.kill();
      assert.equal(killed.status, "stopped");
    } finally {
      server.close();
      await manager.close();
    }
  });
});

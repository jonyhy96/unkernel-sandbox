import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createSandboxServer,
  MockBackend,
  Sandbox,
  SandboxManager,
} from "../src/index.js";

async function startServer(apiKey = null) {
  const manager = new SandboxManager({ backend: new MockBackend() });
  const server = createSandboxServer({ manager, apiKey });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    manager,
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      await manager.close();
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

describe("Streaming Commands (SSE) & Interactive PTY (WebSocket)", () => {
  it("streams stdout, stderr, init, and exit over SSE via sandbox.commands.stream()", async () => {
    const env = await startServer("secret-key");
    try {
      const sbx = await Sandbox.create({ baseUrl: env.baseUrl, apiKey: "secret-key", image: "alpine" });

      const events = [];
      let initPid = null;
      const res = await sbx.commands.stream("echo stream-hello && pwd", {
        onInit: (info) => {
          initPid = info.pid;
          events.push("init");
        },
        onStdout: (text) => events.push(`stdout:${text}`),
        onStderr: (text) => events.push(`stderr:${text}`),
        onExit: (info) => events.push(`exit:${info.exitCode}`),
      });

      assert.ok(initPid !== null);
      assert.equal(res.exitCode, 0);
      assert.match(res.stdout, /stream-hello/);
      assert.ok(events[0] === "init");
      assert.ok(events.some((e) => e.startsWith("stdout:")));
      assert.ok(events.some((e) => e === "exit:0"));

      // Returns 409 JSON before SSE stream opens when sandbox is paused
      await sbx.pause();
      await assert.rejects(
        () => sbx.commands.stream("echo nope"),
        (err) => err.statusCode === 409
      );

      await sbx.kill();
    } finally {
      await env.close();
    }
  });

  it(
    "opens full-duplex WebSocket PTY, enforces auth, echoes input, resizes, and exits cleanly",
    { skip: typeof globalThis.WebSocket !== "function" },
    async () => {
    const env = await startServer("pty-secret");
    try {
      const sbx = await Sandbox.create({ baseUrl: env.baseUrl, apiKey: "pty-secret", image: "alpine" });

      // Unauthorized upgrade without token must fail
      const badWs = new WebSocket(sbx.ptyUrl({ includeToken: false }));
      const badClosed = await new Promise((resolve) => {
        badWs.addEventListener("error", () => resolve("error"));
        badWs.addEventListener("close", () => resolve("close"));
      });
      assert.ok(badClosed === "error" || badClosed === "close");

      // Authorized upgrade succeeds
      const pty = sbx.connectPty({ cols: 90, rows: 30 });
      let received = "";
      pty.onData((_bytes, text) => {
        received += text;
      });

      const exitPromise = new Promise((resolve) => {
        pty.onExit((info) => resolve(info));
      });

      const ready = await pty.ready;
      assert.equal(ready.type, "ready");
      assert.equal(ready.cols, 90);
      assert.equal(ready.rows, 30);
      assert.match(String(ready.pts), /^\/dev\/pts\/\d+$/);

      // Resize and send interactive command
      pty.resize(120, 40);
      pty.write("echo pty-live-ok\n");

      // Wait briefly for output
      const deadline = Date.now() + 2000;
      while (!received.includes("pty-live-ok") && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.match(received, /pty-live-ok/);

      // Send Ctrl+C and then exit
      pty.write("\x03");
      pty.write("exit\n");

      const exitInfo = await exitPromise;
      assert.equal(exitInfo.type, "exit");
      assert.equal(exitInfo.code, 0);

      await sbx.kill();
    } finally {
      await env.close();
    }
  });

  it(
    "handles large binary/text frames (>126 bytes) over RFC 6455 WebSocket",
    { skip: typeof globalThis.WebSocket !== "function" },
    async () => {
    const env = await startServer();
    try {
      const sbx = await Sandbox.create({ baseUrl: env.baseUrl, image: "alpine" });
      const pty = sbx.connectPty({ cols: 100, rows: 24 });
      let output = "";
      pty.onData((_b, text) => {
        output += text;
      });
      await pty.ready;

      const longPayload = "A".repeat(300);
      pty.write(`echo ${longPayload}\n`);

      const deadline = Date.now() + 2000;
      while (!output.includes(longPayload) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(output.includes(longPayload), "Expected 300-byte payload echoed over 16-bit WS frame");
      pty.close();
      await sbx.kill();
    } finally {
      await env.close();
    }
  });

  it("enforces SSE command timeout and handles client AbortController cancellation cleanly", async () => {
    const env = await startServer();
    try {
      const sbx = await Sandbox.create({ baseUrl: env.baseUrl, image: "alpine" });

      // 1. Timeout produces error event and exitCode=124 with timedOut=true
      let timeoutErr = null;
      const timed = await sbx.commands.stream("sleep 5", {
        timeoutMs: 80,
        onError: (e) => {
          timeoutErr = e;
        },
      });
      assert.equal(timeoutErr?.code, "COMMAND_TIMEOUT");
      assert.equal(timed.timedOut, true);
      assert.equal(timed.exitCode, 124);

      // 2. Client AbortController aborts cleanly without leaving hung server resources
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 50);
      await assert.rejects(
        () => sbx.commands.stream("sleep 5", { signal: ac.signal }),
        (err) => err.name === "AbortError"
      );

      await sbx.kill();
    } finally {
      await env.close();
    }
  });

  it("serves local @xterm/xterm & FitAddon assets without auth and renders valid Playground HTML/JS", async () => {
    const env = await startServer("asset-test-key");
    try {
      for (const [assetPath, expectedType] of [
        ["/assets/xterm/xterm.js", "application/javascript"],
        ["/assets/xterm/xterm.css", "text/css"],
        ["/assets/xterm/addon-fit.js", "application/javascript"],
      ]) {
        const res = await fetch(`${env.baseUrl}${assetPath}`);
        assert.equal(res.status, 200, `Expected 200 for ${assetPath}`);
        assert.match(res.headers.get("content-type") || "", new RegExp(expectedType));
        const text = await res.text();
        assert.ok(text.length > 500, `Expected non-empty bundle for ${assetPath}`);
      }

      const pgRes = await fetch(`${env.baseUrl}/playground`);
      assert.equal(pgRes.status, 200);
      const html = await pgRes.text();
      assert.match(html, /\/assets\/xterm\/xterm\.css/);
      assert.match(html, /\/assets\/xterm\/xterm\.js/);
      assert.match(html, /\/assets\/xterm\/addon-fit\.js/);

      // Validate inline <script> block syntax
      const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
      assert.ok(scripts.length >= 1);
      for (const m of scripts) {
        assert.doesNotThrow(() => new Function(m[1]));
      }
    } finally {
      await env.close();
    }
  });
});

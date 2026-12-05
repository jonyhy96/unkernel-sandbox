#!/usr/bin/env node
import {
  AgentRuntime,
  createBackend,
  createRemoteManagerAdapter,
  createSandboxServer,
  CredentialVault,
  detectJspiSupport,
  EgressBroker,
  LlmProxy,
  McpServer,
  MountGuard,
  Sandbox,
  SandboxManager,
  SnapshotStore,
} from "../src/index.js";

function parseArgs(argv) {
  const [cmd = "help", ...rest] = argv;
  const flags = {};
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = rest[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(token);
    }
  }
  return { cmd, flags, positional };
}

function printHelp() {
  console.log(`unkernel-sandbox (usbx) — Zero-KVM WebAssembly Linux Sandbox for AI Agents

Usage:
  usbx doctor                                Check Node.js JSPI & unkernel runtime readiness
  usbx serve [options]                       Start OpenSandbox-compatible HTTP server
    --port <8080>                            Listen port (env: PORT)
    --host <0.0.0.0>                         Bind host (env: HOST)
    --backend <auto|unkernel|mock>           Sandbox runtime backend (default: auto)
    --max-sandboxes <128>                    Max concurrent active sandboxes
    --allow-domains <d1,d2>                  Comma-separated egress FQDN allowlist (empty = public internet w/ SSRF guard)
    --no-internet                            Disable default guest internet access (air-gapped by default)
    --s3-fuse-dir <path>                     Host S3 FUSE / CSI base directory for MountGuard (env: S3_FUSE_DIR)
    --s3-fuse-rw                             Allow read-write mounts & auto-create tenant subdirs under --s3-fuse-dir (env: S3_FUSE_RW=true)
    --snapshot-dir <path>                    Disk directory for pause/resume snapshots (env: SNAPSHOT_DIR)
    --max-snapshot-mb <512>                  Total snapshot storage cap in MiB
    --api-key <token>                        Optional Bearer token (env: SANDBOX_API_KEY)
    --prewarm <N>                            Pre-warm N alpine instances into WarmPool
  usbx mcp [options]                         Start MCP Server over stdio (JSON-RPC 2.0)
    --url <http://...>                       Proxy MCP tools to a remote unkernel-sandbox server
    --api-key <token>                        Optional Bearer token for --url
    --backend <auto|unkernel|mock>           Local backend when --url is omitted
  usbx run "<command>" [--image alpine]      Run a one-shot command in an ephemeral sandbox
  usbx ps [--url http://127.0.0.1:8080]      List sandboxes on a running server
  usbx exec <id> "<command>" [--stream]      Execute a command in an existing sandbox (SSE with --stream)
  usbx shell <id> [options]                  Attach an interactive WebSocket PTY terminal
    --url <http://127.0.0.1:8080>            Target server URL (env: UNKERNEL_SANDBOX_URL)
    --api-key <token>                        Optional Bearer token (env: UNKERNEL_SANDBOX_API_KEY)
    --cwd <path>                             Initial working directory
    --user <name|uid>                        Guest user
    --command <shell>                        Shell binary (default: /bin/sh)
    --detachable                             Keep PTY session alive across disconnects / pause-resume
    --session-id <id>                        Re-attach to an existing detachable PTY session
`);
}

async function cmdDoctor() {
  const jspi = detectJspiSupport();
  let unkernelInstalled = false;
  try {
    await import("unkernel");
    unkernelInstalled = true;
  } catch {
    unkernelInstalled = false;
  }

  console.log(
    JSON.stringify(
      {
        nodeVersion: jspi.nodeVersion,
        jspiSupported: jspi.supported,
        unkernelInstalled,
        recommendedBackend: jspi.supported && unkernelInstalled ? "unkernel" : "mock",
        hint: jspi.hint,
      },
      null,
      2
    )
  );
}

async function cmdServe(flags) {
  const port = Number.parseInt(flags.port || process.env.PORT || "8080", 10);
  const host = flags.host || process.env.HOST || "0.0.0.0";
  const backendMode = flags.backend || process.env.SANDBOX_BACKEND || "auto";
  const maxSandboxes = Number.parseInt(flags["max-sandboxes"] || "128", 10);
  const apiKey = flags["api-key"] || process.env.SANDBOX_API_KEY || null;

  const backend = await createBackend(backendMode);
  const allowlist = (flags["allow-domains"] || process.env.EGRESS_ALLOWLIST || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const vault = new CredentialVault();
  const egressBroker = new EgressBroker({ allowlist, vault });
  const llmProxy = new LlmProxy();
  const s3FuseDir = flags["s3-fuse-dir"] || process.env.S3_FUSE_DIR || null;
  const s3FuseRw =
    Boolean(flags["s3-fuse-rw"]) || process.env.S3_FUSE_RW === "true" || process.env.S3_FUSE_RW === "1";
  const mountGuard = s3FuseDir
    ? new MountGuard({
        baseDir: s3FuseDir,
        readOnly: !s3FuseRw,
        autoCreate: s3FuseRw || Boolean(flags["s3-fuse-auto-create"]),
      })
    : null;

  const snapshotDir = flags["snapshot-dir"] || process.env.SNAPSHOT_DIR || null;
  const maxSnapshotMb = Number.parseInt(flags["max-snapshot-mb"] || "512", 10);
  const snapshots = new SnapshotStore({
    dir: snapshotDir,
    maxTotalBytes: maxSnapshotMb * 1024 * 1024,
  });

  const defaultInternet =
    !flags["no-internet"] && process.env.SANDBOX_INTERNET !== "false";

  const manager = new SandboxManager({
    backend,
    maxSandboxes,
    defaultInternet,
    mountGuard,
    snapshots,
    egressBroker,
    llmProxy,
  });

  const agentRuntime = new AgentRuntime({ manager, llmProxy, egressBroker });
  const server = createSandboxServer({ manager, agentRuntime, egressBroker, apiKey });

  server.on("error", async (err) => {
    if (err.code === "EADDRINUSE") {
      console.error(
        `[unkernel-sandbox] Port ${port} is already in use on ${host}. Retry with: PORT=${port + 1} npm start (or --port ${port + 1})`
      );
    } else {
      console.error(`[unkernel-sandbox] Server failed to start: ${err.message}`);
    }
    await manager.close();
    process.exit(1);
  });

  server.listen(port, host, () => {
    const displayHost = host === "0.0.0.0" ? "127.0.0.1" : host;
    console.log(
      `[unkernel-sandbox] listening on http://${host}:${port} (backend=${backend.name}, maxSandboxes=${maxSandboxes}, internet=${defaultInternet ? "on(ssrf-guarded)" : "off"}, allowlist=${allowlist.join(",") || "public"}${s3FuseDir ? `, s3Fuse=${s3FuseDir}(${s3FuseRw ? "rw" : "ro"})` : ""})`
    );
    console.log(`[unkernel-sandbox] Web Playground: http://${displayHost}:${port}/playground`);
    console.log(`[unkernel-sandbox] MCP HTTP endpoint: http://${displayHost}:${port}/mcp`);

    const prewarmCount = Number.parseInt(flags.prewarm || "0", 10);
    if (prewarmCount > 0) {
      manager.warmPool
        .prewarm(
          {
            distro: flags["prewarm-image"] || "alpine",
            memoryMiB: 128,
            cpus: 1,
            hasNet: defaultInternet,
          },
          prewarmCount
        )
        .then((n) => console.log(`[unkernel-sandbox] WarmPool prewarmed ${n} instance(s)`))
        .catch((err) => console.error(`[unkernel-sandbox] WarmPool prewarm failed: ${err.message}`));
    }
  });

  const shutdown = async () => {
    console.log("\n[unkernel-sandbox] shutting down...");
    await manager.close();
    server.close();
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function cmdRun(flags, positional) {
  const command = positional.join(" ");
  if (!command) {
    console.error("Error: missing command. Example: usbx run \"uname -a\"");
    process.exit(1);
  }
  const backend = await createBackend(flags.backend || "auto");
  const manager = new SandboxManager({ backend });
  try {
    const sbx = await manager.create({ image: flags.image || "alpine" });
    const res = await manager.exec(sbx.id, command);
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    await manager.kill(sbx.id);
    process.exit(res.exitCode);
  } finally {
    await manager.close();
  }
}

async function cmdPs(flags) {
  const baseUrl = (flags.url || process.env.UNKERNEL_SANDBOX_URL || "http://127.0.0.1:8080").replace(/\/$/, "");
  const headers = {};
  const apiKey = flags["api-key"] || process.env.UNKERNEL_SANDBOX_API_KEY;
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const res = await fetch(`${baseUrl}/v1/sandboxes`, { headers });
  const data = await res.json();
  console.log(JSON.stringify(data, null, 2));
}

async function cmdExec(flags, positional) {
  const [id, ...cmdParts] = positional;
  const command = cmdParts.join(" ");
  if (!id || !command) {
    console.error("Usage: usbx exec <sandbox-id> \"<command>\" [--stream]");
    process.exit(1);
  }
  const sbx = await Sandbox.connect(id, {
    baseUrl: flags.url,
    apiKey: flags["api-key"],
  });
  if (flags.stream) {
    const res = await sbx.commands.stream(command, {
      onStdout: (chunk) => process.stdout.write(chunk),
      onStderr: (chunk) => process.stderr.write(chunk),
      onError: (err) => process.stderr.write(`\n[stream error] ${err.message}\n`),
    });
    process.exit(res.exitCode ?? 0);
  }
  const res = await sbx.commands.run(command);
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.exitCode);
}

async function cmdShell(flags, positional) {
  const [id] = positional;
  if (!id) {
    console.error("Usage: usbx shell <sandbox-id> [--url http://127.0.0.1:8080]");
    process.exit(1);
  }
  const sbx = await Sandbox.connect(id, {
    baseUrl: flags.url,
    apiKey: flags["api-key"],
  });

  const cols = process.stdout.columns || 80;
  const rows = process.stdout.rows || 24;
  const pty = sbx.connectPty({
    cols,
    rows,
    cwd: flags.cwd,
    user: flags.user,
    term: process.env.TERM || "xterm-256color",
    command: flags.command,
    detachable: Boolean(flags.detachable),
    sessionId: flags["session-id"],
  });

  const isTty = Boolean(process.stdin.isTTY);
  let restored = false;
  let exitCode = 0;

  const restoreTty = () => {
    if (restored) return;
    restored = true;
    if (isTty) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
    }
    process.stdin.pause();
  };

  pty.onData((bytes) => {
    process.stdout.write(Buffer.from(bytes));
  });

  pty.onExit((info) => {
    exitCode = typeof info.code === "number" ? info.code : 0;
  });

  try {
    const ready = await pty.ready;
    if (ready.detachable && ready.sessionId) {
      process.stderr.write(
        `[usbx] attached to ${id} (${ready.pts || "pty"}, pid=${ready.pid}, sessionId=${ready.sessionId})\r\n`
      );
    }
  } catch (err) {
    console.error(`[usbx] failed to attach PTY: ${err.message}`);
    process.exit(1);
  }

  if (isTty) {
    process.stdin.setRawMode(true);
  }
  process.stdin.resume();

  const onStdinData = (chunk) => {
    if (pty.ws.readyState === 1) {
      pty.ws.send(chunk);
    }
  };
  const onResize = () => {
    if (pty.ws.readyState === 1) {
      pty.resize(process.stdout.columns || 80, process.stdout.rows || 24);
    }
  };

  process.stdin.on("data", onStdinData);
  process.stdout.on("resize", onResize);

  await new Promise((resolve) => {
    pty.ws.addEventListener("close", () => {
      process.stdin.off("data", onStdinData);
      process.stdout.off("resize", onResize);
      restoreTty();
      resolve();
    });
  });

  process.exit(exitCode);
}

async function cmdMcp(flags) {
  const remoteUrl = flags.url || process.env.UNKERNEL_SANDBOX_URL || null;
  const apiKey = flags["api-key"] || process.env.UNKERNEL_SANDBOX_API_KEY || null;

  let manager;
  let localManager = null;
  if (remoteUrl) {
    manager = createRemoteManagerAdapter({ baseUrl: remoteUrl, apiKey });
  } else {
    const backend = await createBackend(flags.backend || process.env.SANDBOX_BACKEND || "auto");
    localManager = new SandboxManager({ backend });
    manager = localManager;
  }

  const mcp = new McpServer({ manager });
  const rl = mcp.serveStdio(process.stdin, process.stdout);

  const cleanup = async () => {
    rl.close();
    if (localManager) await localManager.close();
    process.exit(0);
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
  process.stdin.on("end", cleanup);
}

const { cmd, flags, positional } = parseArgs(process.argv.slice(2));
switch (cmd) {
  case "doctor":
    await cmdDoctor();
    break;
  case "serve":
    await cmdServe(flags);
    break;
  case "mcp":
    await cmdMcp(flags);
    break;
  case "run":
    await cmdRun(flags, positional);
    break;
  case "ps":
    await cmdPs(flags);
    break;
  case "exec":
    await cmdExec(flags, positional);
    break;
  case "shell":
    await cmdShell(flags, positional);
    break;
  default:
    printHelp();
    break;
}

# unkernel-sandbox

**Zero-KVM WebAssembly Linux Sandbox for AI Agents** — powered by [`pithings/unkernel`](https://github.com/pithings/unkernel) (real Linux 7.x kernel compiled to WebAssembly + `kwemu`), featuring an **OpenSandbox-compatible REST API & SDK**, **zero-credential Egress & LLM Policy Brokers**, **S3 FUSE / `9p` storage bridges**, **Warm Pool + Snapshot pause/resume**, and **non-privileged Kubernetes deployment**.

---

## Why `unkernel-sandbox`?

| Capability | Traditional KVM MicroVM (Firecracker / Kata) | Pure WASI Sandbox | **`unkernel-sandbox` (Wasm-hosted Linux)** |
| :--- | :--- | :--- | :--- |
| **Full Linux Shell (`bash`, `apt`/`apk`, `git`, `python`, `node`)** | Yes | No | **Yes** (real Linux 7.x MMU, `ext4`, `overlayfs`, `9p`, `AF_VSOCK`) |
| **Requires `/dev/kvm` / Bare Metal in K8s?** | Yes | No | **No** (runs in standard non-root K8s Pods & Serverless Pods) |
| **Guest RAM Footprint** | ~128–512 MiB+ | Few MiB | **~48–128 MiB** |
| **Zero-Credential Egress & LLM Proxy** | Sidecar / iptables | Host import | **Native** (no host NIC; all I/O mediated by Host Policy Broker) |
| **S3 FUSE / Object Storage Mounts** | Requires `virtio-fs` or guest FUSE | Custom WASI VFS | **Native `9p` mount** (`MountGuard` for S3 CSI or userspace `S3VirtualFs`) |
| **CPU-Bound Throughput** | ~1x native | Near-native | **~3x–30x slower** (`kwemu` software emulation — best for I/O-bound Agents) |

> **Honest architectural boundary**: `unkernel-sandbox` excels at Coding Agents, shell/tool execution, code interpreters, and multi-tenant Kubernetes environments where `/dev/kvm` is unavailable. Heavy GPU/CUDA workloads, large C++/Rust compiles, or headless Chrome/Playwright should be routed to native KVM/Kata runtimes.

---

## Architecture

```text
Client / Agent Orchestrator (OpenSandbox-compatible SDK & CLI)
                      │  HTTP / SSE
                      ▼
┌──────────────────────────────────────────────────────────────────────┐
│ Non-Privileged K8s Worker Pod (Node.js 22+ JSPI, zero /dev/kvm)      │
│                                                                      │
│  ┌─────────────────────┐  ┌───────────────────────────────────────┐  │
│  │ SandboxManager      │  │ Host Policy Brokers (Zero-Credential) │  │
│  │ • WarmPool          │  │ • LlmProxy (Host API Key + Budgets)   │  │
│  │ • SnapshotStore     │  │ • EgressBroker (Allowlist + SSRF)     │  │
│  │ • TTL Reaper        │  │ • CredentialVault (Host-bound tokens) │  │
│  │ • AgentRuntime+HITL │  │ • MountGuard / S3VirtualFs (9p)       │  │
│  └──────────┬──────────┘  └───────────────────┬───────────────────┘  │
│             │ AF_VSOCK / SDK                  │ 9p / Wisp Proxy      │
│  ┌──────────▼─────────────────────────────────▼───────────────────┐  │
│  │ WebAssembly Sandbox (unkernel.wasm = Linux 7.x + kwemu aarch64)│  │
│  │  • /workspace (ext4 overlay)   • /mnt/s3 (9p isolated mount)   │  │
│  │  • Unmodified Alpine / Debian / custom ARM64 Docker rootfs     │  │
│  └────────────────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────────────┘
```

---

## Quick Start

### 1. Check Environment Readiness

```bash
node ./bin/unkernel-sandbox.js doctor
```

- **Live Wasm Linux (`--backend unkernel`)**: Requires **Node.js 24+** with `--experimental-wasm-jspi` (or **Node.js 25+** where `WebAssembly.Suspending` is enabled by default) and `npm install unkernel`.
- **Local Dev / Offline CI (`--backend mock`)**: Works out-of-the-box on **Node.js 18+** with zero external dependencies.

### 2. Start the Server

```bash
# Auto-detects unkernel + JSPI, falls back to mock if unavailable
node ./bin/unkernel-sandbox.js serve \
  --port 8080 \
  --allow-domains "pypi.org,registry.npmjs.org" \
  --prewarm 2
```

With real `unkernel` on Node 24+:

```bash
npm install unkernel
node --experimental-wasm-jspi ./bin/unkernel-sandbox.js serve --backend unkernel --port 8080
```

### 3. Use the OpenSandbox-Compatible SDK

```js
import { Sandbox } from "unkernel-sandbox/sdk";

const sandbox = await Sandbox.create({
  baseUrl: "http://127.0.0.1:8080",
  image: "alpine",
  memoryMiB: 128,
});

// Execute shell commands (one-shot JSON or real-time SSE stream)
const exec = await sandbox.commands.run("uname -a");
console.log(exec.stdout);

await sandbox.commands.stream("for i in 1 2 3; do echo tick $i; sleep 0.2; done", {
  onStdout: (chunk) => process.stdout.write(chunk),
});

// Attach an interactive full-duplex Linux PTY over WebSocket
const pty = sandbox.connectPty({ cols: 120, rows: 36 });
pty.onData((_bytes, text) => process.stdout.write(text));
await pty.ready;
pty.write("uname -a\n");
pty.resize(140, 40);
pty.close();

// Read & write workspace files
await sandbox.files.write("/workspace/hello.py", "print('hello from unkernel')\n");
console.log(await sandbox.files.read("/workspace/hello.py"));

// Run a full multi-step Agent turn (LLM key stays on host!)
const turn = await sandbox.agent.runTurn("Inspect /workspace and summarize its files.");
console.log(turn.answer);

// Pause (snapshot memory+CPU & free RAM) and Resume later
await sandbox.pause();
await sandbox.resume();

await sandbox.kill();
```

### 4. MCP Server (Claude Code / Cursor / Codex / K8s Agents)

Connect any MCP-compatible AI Agent directly to `unkernel-sandbox` over **stdio** or **HTTP (`POST /mcp`)**:

```json
{
  "mcpServers": {
    "unkernel-sandbox": {
      "command": "node",
      "args": ["/path/to/unkernel-sandbox/bin/unkernel-sandbox.js", "mcp", "--backend", "unkernel"]
    }
  }
}
```

Or proxy stdio MCP to a remote Kubernetes cluster service (`--url http://unkernel-sandbox.default.svc`), or point HTTP MCP clients straight to `POST http://<host>:8080/mcp`.

### 5. CLI & Interactive Terminal (`usbx shell`)

```bash
node ./bin/unkernel-sandbox.js run "uname -a"
node ./bin/unkernel-sandbox.js ps --url http://127.0.0.1:8080
node ./bin/unkernel-sandbox.js exec <sandbox-id> "for i in 1 2 3; do echo \$i; sleep 0.3; done" --stream
node ./bin/unkernel-sandbox.js shell <sandbox-id> --url http://127.0.0.1:8080
```

---

## HTTP API Reference (OpenSandbox-Aligned)

| Endpoint | Method | Description |
| :--- | :--- | :--- |
| `/` or `/playground` | `GET` | Interactive Web Playground UI (sandbox lifecycle, terminal, files, SSE Agent & SSRF tester) |
| `/mcp` | `POST` | Standard MCP (Model Context Protocol) JSON-RPC 2.0 endpoint (9 sandbox tools) |
| `/healthz` | `GET` | Health probe & active backend info |
| `/v1/stats` | `GET` | Active sandboxes, warm pool hits/misses, snapshot count, mesh peers |
| `/v1/mesh` | `GET` | Active `SandboxMesh` virtual peers & connection ACL audit log |
| `/v1/sandboxes` | `POST` | Create sandbox (`image`, `tenantId`, `memoryMiB`, `cpus`, `mounts`, `network`, `ttlMs`) |
| `/v1/sandboxes` | `GET` | List sandboxes (filter by `tenantId`, `status`) |
| `/v1/sandboxes/:id` | `GET` / `DELETE` | Inspect or destroy sandbox |
| `/v1/sandboxes/:id/pause` | `POST` | Snapshot memory/CPU state and release VM memory |
| `/v1/sandboxes/:id/resume` | `POST` | Restore sandbox from saved snapshot |
| `/v1/sandboxes/:id/commands` | `POST` | Run shell command (returns JSON, or real-time SSE `init`/`stdout`/`stderr`/`exit` when `Accept: text/event-stream`) |
| `/v1/sandboxes/:id/pty` | `GET` (`WS`) | Full-duplex WebSocket PTY (`/dev/pts`) with binary I/O, JSON `resize` (`SIGWINCH`), `signal`, `detachable`/`sessionId` |
| `/v1/sandboxes/:id/files/write` | `POST` | Write file inside sandbox |
| `/v1/sandboxes/:id/files/read` | `GET` | Read file (`?path=/workspace/...`) |
| `/v1/sandboxes/:id/files/list` | `GET` | List directory entries (`?path=/workspace`) |
| `/v1/sandboxes/:id/turns` | `POST` | Run Agent loop turn (returns JSON or SSE stream when `Accept: text/event-stream`) |
| `/v1/sandboxes/:id/egress/fetch` | `POST` | Policy-enforced outbound fetch (allowlist + SSRF guard + Credential Vault) |
| `/v1/sandboxes/:id/preview/:port/*` | `ALL` | Reverse-proxy preview tunnel into guest loopback port via `AF_VSOCK` |

---

## Kubernetes Deployment & Custom Images

- **Kubernetes**: Ready-to-apply non-root, `readOnlyRootFilesystem`, `drop: [ALL]` manifests in [`deploy/k8s/deployment.yaml`](deploy/k8s/deployment.yaml) and [`deploy/k8s/service.yaml`](deploy/k8s/service.yaml) — no `/dev/kvm` required, with optional gVisor (`runtimeClassName: gvisor`) and S3 FUSE CSI PVC wiring. See [`docs/kubernetes.md`](docs/kubernetes.md) for Sidecar, Service, and StatefulSet multi-replica topologies.
- **Custom Base Images**: Convert any `linux/arm64` Dockerfile into an `.erofs` / `.ext4` rootfs image with [`scripts/build-rootfs.sh`](scripts/build-rootfs.sh). See [`docs/custom-images.md`](docs/custom-images.md).

---

## Testing

```bash
npm test
```

Covers SSRF IPv4/IPv6/metadata blocking, Credential Vault origin scoping, Egress allowlist & redirect protection, `MountGuard` symlink/path-traversal defense, `S3VirtualFs` LRU/read-only enforcement, `WarmPool` & `pause/resume` snapshots, full `AgentRuntime` tool loops + HITL approval gates, and HTTP Server + Client SDK end-to-end integration.

---

## License

Apache-2.0 — see [LICENSE](LICENSE).

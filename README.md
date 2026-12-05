# unkernel-sandbox

[![CI](https://github.com/jonyhy96/unkernel-sandbox/actions/workflows/ci.yml/badge.svg)](https://github.com/jonyhy96/unkernel-sandbox/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/jonyhy96/unkernel-sandbox)](https://github.com/jonyhy96/unkernel-sandbox/releases)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

**Zero-KVM WebAssembly Linux Sandbox for AI Agents** — powered by [`pithings/unkernel`](https://github.com/pithings/unkernel) (a real Linux 7.x kernel compiled to WebAssembly + `kwemu`), featuring an **OpenSandbox-aligned REST API & JS/TS SDK**, **real-time SSE command streaming & full-duplex WebSocket PTY (`xterm.js` + `usbx shell`)**, **SSRF-guarded guest internet + zero-trust `SandboxMesh`**, **S3 FUSE / CSI `9p` mounts (`MountGuard` RO/RW)**, **Warm Pool + disk-backed Pause/Resume snapshots**, **built-in MCP Server (stdio & HTTP)**, and **non-privileged Kubernetes deployment**.

---

## Why `unkernel-sandbox`?

| Capability | Traditional KVM MicroVM (Firecracker / Kata) | Pure WASI Sandbox | **`unkernel-sandbox` (Wasm-hosted Linux)** |
| :--- | :--- | :--- | :--- |
| **Full Linux Shell (`sh`, `apk`/`apt`, `git`, `python`, `node`)** | Yes | No | **Yes** (real Linux 7.x MMU, `ext4`, `overlayfs`, `9p`, `/dev/pts`, `AF_VSOCK`) |
| **Requires `/dev/kvm` or Bare-Metal K8s Nodes?** | Yes | No | **No** (runs in standard non-root K8s Pods & Serverless Pods) |
| **Per-Sandbox Resident Memory (RSS)** | ~128–512 MiB+ | Few MiB | **~20 MiB actual RSS** (full dedicated Linux 7.x kernel per sandbox) |
| **Cold Start / Warm Pool / Pause-Resume** | ~0.5–2s+ (KVM required) | Few ms | **~173 ms cold / 8 ms WarmPool / 26 ms pause → 51 ms resume** |
| **Guest Internet + SSRF Protection** | Sidecar / iptables | Host import | **Native NIC-level `policyBackend`** (blocks `127.0.0.0/8`, `169.254.169.254`, RFC1918, `*.cluster.local` + SNI/Host allowlist) |
| **S3 FUSE / CSI Mounts** | `virtio-fs` or guest FUSE | Custom WASI VFS | **Native `9p` mount** (`MountGuard` for S3/JuiceFS CSI RO/RW or userspace `S3VirtualFs`) |
| **CPU-Bound Throughput** | ~1× native | Near-native | **~4×–15× slower** (`kwemu` software emulation — best for I/O-bound Agents) |

---

## Comparison with OpenSandbox (`alibaba/OpenSandbox`)

`unkernel-sandbox` aligns closely with [OpenSandbox](https://github.com/alibaba/OpenSandbox) on developer ergonomics and lifecycle semantics, while targeting a complementary runtime sweet spot (**zero-KVM strong kernel isolation** vs. **native container/KVM compute**).

### Feature Matrix

| Dimension | OpenSandbox (`v1.3.1` on K8s) | `unkernel-sandbox` | Notes |
| :--- | :---: | :---: | :--- |
| **Lifecycle API** (`create` / `get` / `list` / `kill` + TTL) | ✅ Full | ✅ Full | OpenSandbox-aligned REST API & JS/TS SDK |
| **Streaming Exec (SSE)** | ✅ Go `execd` | ✅ Native SSE (`POST /commands` + `Accept: text/event-stream`) | Real-time `init`/`stdout`/`stderr`/`exit`, timeout `SIGKILL`, client-disconnect cleanup |
| **Interactive PTY Terminal** | ✅ `execd` | ✅ Native `/dev/pts` WebSocket PTY + local `xterm.js` + `usbx shell` | Full RFC 6455 WS, `SIGWINCH` resize, `detachable`/`sessionId` |
| **Strong Kernel Isolation Without `/dev/kvm`** | ⚠️ Standard Pods share host kernel; Kata/Firecracker requires `/dev/kvm` | ✅ **Every sandbox runs its own Linux 7.x Wasm kernel** (zero `/dev/kvm`, stackable with gVisor) | Major win on standard cloud K8s & Serverless Pods |
| **Pause / Resume Snapshots Without KVM** | ❌ Requires Firecracker/CRIU on K8s | ✅ **Out-of-the-box** (`26 ms` pause to disk / `51 ms` resume) | Frees Node.js heap while preserving live guest state |
| **Warm Pool** | ✅ Cluster-level `Pool` CRD | ✅ In-process `WarmPool` (`8 ms` acquire, works with default internet) | OpenSandbox scales pool across nodes; `unkernel` is an order of magnitude faster |
| **Outbound Internet & Egress Security** | ✅ `egress` Sidecar (`dns+nft` + MITM credential injection) | ✅ **NIC-level SSRF guard + SNI/Host allowlist** (`policyBackend`) + `EgressBroker`/`CredentialVault`/`LlmProxy` | OpenSandbox has transparent MITM secret injection; `unkernel` blocks SSRF at virtual NIC with zero iptables/netadmin |
| **K8s CSI / S3 Storage Mounts** | ✅ Native K8s Pod PVC | ✅ Pod CSI PVC → `MountGuard` → guest **`9p`** (`--s3-fuse-dir`, `--s3-fuse-rw`, per-mount RO override) | Zero `/dev/fuse` or privileged mode inside sandboxes |
| **Multi-Sandbox Private Mesh** | ⚠️ Relies on K8s CNI / NetworkPolicy | ✅ Built-in zero-trust **`SandboxMesh`** (`*.mesh` over `AF_VSOCK` + port ACL) | Zero host sockets or CNI configuration needed |
| **MCP Server & Web Playground** | ⚠️ External integration | ✅ **Built-in `usbx mcp` (stdio) + `POST /mcp` + local-hosted `xterm.js` Playground** | Drop-in ready for Claude Code / Cursor / Codex |
| **Multi-Node K8s Orchestration & Gateway** | ✅ Native CRDs + Controller + standalone Ingress Gateway | ⚠️ Single-worker in-memory state (multi-replica uses Sidecar or StatefulSet + Router) | OpenSandbox has a much more mature cluster control plane |
| **Binary File Streaming (`upload`/`download`)** | ✅ Native streaming HTTP | ⚠️ JSON/UTF-8 file endpoints | OpenSandbox is faster for large binary artifacts |
| **OCI Image Support** | ✅ Any Docker/OCI image (`x86_64`/`arm64`) | ✅ **Direct OCI Registry v2 pull (`linux/arm64`)** + auto-run `ENTRYPOINT`/`CMD` + `/logs` (`?follow=true`) — zero Docker Daemon, parallel layer fetch & ZSTD EROFS digest cache | Supports multi-arch & ARM64 OCI registries without root/privileged mode (`x86_64`-only images rejected cleanly) |
| **Native `x86_64`, Heavy Compiles, Chrome, GPU** | ✅ **Full native support** (Playwright, VNC, VS Code, CUDA) | ❌ `aarch64`/`riscv64` software emulation (`kwemu`) | Complementary workloads — use KVM/containers for heavy compute & GUI |

### Same-Cluster Kubernetes Benchmark (`kind` K8s v1.37)

Measured head-to-head in the **same local Kubernetes cluster** with pre-cached Alpine images (`OpenSandbox release-1.3.1-rc.1` BatchSandbox `alpine:3.20` Pods vs. `unkernel-sandbox` single non-privileged Pod on Node.js 26 LTS + `unkernel@0.3.0` Linux 7.3.4+):

| Benchmark | OpenSandbox (`alpine:3.20` Pod) | `unkernel-sandbox` (`alpine` cold) | `unkernel-sandbox` (WarmPool) | Takeaway |
| :--- | :---: | :---: | :---: | :--- |
| **Cold Start** (Create → first `echo ready`, p50) | `2,024 ms` | **`173 ms`** | **`8 ms`** | **11.7×** faster cold / **253×** faster warm |
| **5× Concurrent Burst Startup** | `2,461 ms` | **`593 ms`** | — | **4.15×** faster burst |
| **Hot Command Round-Trip** (`echo ok`, p50) | `207 ms` | **`5 ms`** | — | **41×** lower short-command latency |
| **64 KB File Write** (p50) | **`17 ms`** | `19 ms` | — | Roughly tied |
| **64 KB File Read** (p50) | **`6 ms`** | `13 ms` | — | OpenSandbox **2.2×** faster (raw binary stream) |
| **CPU-Bound Loop** (`awk` 200k iterations) | **`305 ms`** | `1,485 ms` | — | **OpenSandbox wins (~5×–14× faster raw CPU)** |
| **4 MB SHA-256** (`dd \| sha256sum`) | `224 ms` | **`73 ms`** | — | Short bursts favor `unkernel` RPC; sustained CPU favors native |
| **Pause (Snapshot) → Resume** | Unavailable on standard K8s (no KVM/CRIU) | **`26 ms` / `51 ms`** | — | Works on any non-privileged K8s node |
| **Incremental Memory per Active Sandbox** (`crictl stats`) | `+4.7 MiB` *(shares host kernel)* | **`+20.2 MiB`** *(full dedicated Linux 7.x kernel)* | — | Full kernel isolation at ~1/10th KVM RAM cost |

### Pros, Cons & When to Choose Which

**Choose `unkernel-sandbox` when:**
- You run on **standard cloud K8s or Serverless Pods without `/dev/kvm`**, yet refuse to let untrusted AI-generated code share the host kernel.
- You need **sub-second cold starts (~173 ms), instant WarmPool (~8 ms), low-latency tool loops (~5 ms), or millisecond Pause/Resume snapshots (~26 ms / 51 ms)** for HITL approval pauses.
- Your workload is **I/O-bound AI Agents** (Coding Agents, shell/MCP tool runners, lightweight Python/Node scripts, multi-agent `SandboxMesh` workflows, S3 CSI data analysis).

**Choose OpenSandbox (or hybrid routing) when:**
- You need **native `x86_64` binaries, heavy C++/Rust builds, data-science/ML compute, GPU/CUDA, Playwright/Headless Chrome, or desktop VNC/VS Code**.
- You need **cluster-wide multi-node CRD scheduling**, a dedicated **Ingress Gateway** with custom wildcard preview domains, or **high-throughput streaming binary transfers**.

---

## Architecture

```text
Client / Agent Orchestrator (SDK, CLI `usbx shell`, MCP, Web Playground)
                      │  HTTP / SSE / WebSocket PTY / MCP
                      ▼
┌──────────────────────────────────────────────────────────────────────┐
│ Non-Privileged K8s Worker Pod (Node.js 24+ JSPI / Node.js 26 LTS)    │
│                                                                      │
│  ┌─────────────────────┐  ┌───────────────────────────────────────┐  │
│  │ SandboxManager      │  │ Host Security & Storage Plane         │  │
│  │ • WarmPool (Switch) │  │ • NIC PolicyBackend (SSRF + SNI/Host) │  │
│  │ • SnapshotStore     │  │ • SandboxMesh (Zero-Trust AF_VSOCK)   │  │
│  │ • TTL Reaper        │  │ • LlmProxy / EgressBroker / Vault     │  │
│  │ • SSE + WS PTY      │  │ • MountGuard (CSI RO/RW) / S3VirtualFs│  │
│  └──────────┬──────────┘  └───────────────────┬───────────────────┘  │
│             │ kwtty / AF_VSOCK                │ eth0 Policy / 9p     │
│  ┌──────────▼─────────────────────────────────▼───────────────────┐  │
│  │ WebAssembly Sandbox (unkernel.wasm = Linux 7.x + kwemu aarch64)│  │
│  │  • Dedicated Linux 7.x kernel & /dev/pts   • eth0 (10.0.2.15)  │  │
│  │  • Unmodified Alpine / Debian / custom ARM64 rootfs + 9p mounts│  │
│  └────────────────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────────────┘
```

---

## Quick Start

### 1. Install & Check Environment Readiness

```bash
npm install
node ./bin/unkernel-sandbox.js doctor
```

- **Live Wasm Linux (`--backend unkernel`)**: Requires **Node.js 24+** (`--experimental-wasm-jspi`) or **Node.js 25 / 26 LTS** (native `WebAssembly.Suspending`). `unkernel` is included as an `optionalDependency`.
- **Local Dev / Offline CI (`--backend mock`)**: Works out-of-the-box on **Node.js 18+**.

### 2. Start the Server

```bash
# Auto-detects unkernel + JSPI; SSRF-guarded guest internet is enabled by default
node ./bin/unkernel-sandbox.js serve \
  --port 8080 \
  --prewarm 2

# Restrict outbound guest domains & mount a writable S3/JuiceFS CSI directory
node ./bin/unkernel-sandbox.js serve \
  --port 8080 \
  --allow-domains "pypi.org,files.pythonhosted.org,registry.npmjs.org" \
  --s3-fuse-dir /mnt/s3-csi \
  --s3-fuse-rw \
  --snapshot-dir /tmp/unkernel-snapshots \
  --prewarm 2
```

Open **`http://127.0.0.1:8080/playground`** for the built-in Web Playground (local-hosted `xterm.js` Live PTY, SSE streaming terminal, file browser/editor, Agent SSE stream, and SSRF/Preview testers).

### 3. Use the JS/TS SDK

```js
import { Sandbox } from "unkernel-sandbox/sdk";

const sandbox = await Sandbox.create({
  baseUrl: "http://127.0.0.1:8080",
  image: "alpine", // or any linux/arm64 OCI image like "python:3.12-alpine" or "ghcr.io/org/app:v1"
  memoryMiB: 128,
  internet: true, // default: true (SSRF-guarded); set false for air-gapped
});

// One-shot execution
const exec = await sandbox.commands.run("uname -a");
console.log(exec.stdout);

// Real-time SSE streaming execution
await sandbox.commands.stream("for i in 1 2 3; do echo tick $i; sleep 0.2; done", {
  onStdout: (chunk) => process.stdout.write(chunk),
});

// Interactive full-duplex Linux PTY over WebSocket
const pty = sandbox.connectPty({ cols: 120, rows: 36 });
pty.onData((_bytes, text) => process.stdout.write(text));
await pty.ready;
pty.write("python3 -c 'print(111*222)'\n");
pty.resize(140, 40);
pty.close();

// Read & write files (respects image's native home directory, zero implicit injections)
await sandbox.files.write("hello.py", "print('hello from unkernel')\n");
console.log(await sandbox.files.read("hello.py"));

// Pause (snapshot memory+CPU to disk & free RAM) and Resume later
await sandbox.pause();
await sandbox.resume();

await sandbox.kill();
```

### 4. MCP Server (Claude Code / Cursor / Codex / K8s Agents)

Connect any MCP-compatible AI Agent over **stdio** or **HTTP (`POST /mcp`)**:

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

Or proxy stdio MCP to a remote cluster service (`usbx mcp --url http://unkernel-sandbox.default.svc`), or point HTTP MCP clients directly to `POST http://<host>:8080/mcp`.

### 5. CLI & Interactive Terminal (`usbx`)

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
| `/` or `/playground` | `GET` | Web Playground UI (local-hosted `xterm.js` Live PTY, SSE terminal, files, Agent SSE, SSRF & preview testers) |
| `/assets/xterm/*` | `GET` | Local static `@xterm/xterm` & `@xterm/addon-fit` bundles (no external CDN required) |
| `/mcp` | `POST` | Standard MCP (Model Context Protocol) JSON-RPC 2.0 endpoint (9 sandbox tools) |
| `/healthz` | `GET` | Health probe & active backend info |
| `/v1/stats` | `GET` | Active/paused sandboxes, WarmPool metrics, snapshot storage stats, mesh peers, internet default |
| `/v1/mesh` | `GET` | Active `SandboxMesh` virtual peers & connection ACL audit log |
| `/v1/sandboxes` | `POST` | Create sandbox (`image`, `tenantId`, `memoryMiB`, `cpus`, `internet`, `mounts`, `network`, `egressPolicy`, `ttlMs`) |
| `/v1/sandboxes` | `GET` | List sandboxes (filter by `tenantId`, `status`) |
| `/v1/sandboxes/:id` | `GET` / `DELETE` | Inspect or destroy sandbox |
| `/v1/sandboxes/:id/pause` | `POST` | Snapshot memory/CPU state (to disk when `--snapshot-dir` is set) and release VM memory |
| `/v1/sandboxes/:id/resume` | `POST` | Restore sandbox from saved snapshot |
| `/v1/sandboxes/:id/commands` | `POST` | Run shell command (JSON, or real-time SSE `init`/`stdout`/`stderr`/`exit` when `Accept: text/event-stream`) |
| `/v1/sandboxes/:id/logs` | `GET` | Fetch entrypoint `stdout`/`stderr` logs (JSON, or live SSE stream via `?follow=true`) |
| `/v1/sandboxes/:id/pty` | `GET` (`WS`) | Full-duplex WebSocket PTY (`/dev/pts`) with binary I/O, JSON `resize` (`SIGWINCH`), `signal`, `detachable`/`sessionId` |
| `/v1/sandboxes/:id/files/write` | `POST` | Write file inside sandbox |
| `/v1/sandboxes/:id/files/read` | `GET` | Read file (`?path=...`) |
| `/v1/sandboxes/:id/files/list` | `GET` | List directory entries (`?path=.`) |
| `/v1/sandboxes/:id/turns` | `POST` | Run Agent loop turn (JSON or SSE stream via `Accept: text/event-stream`) |
| `/v1/sandboxes/:id/egress/fetch` | `POST` | Policy-enforced outbound fetch (allowlist + SSRF guard + Credential Vault) |
| `/v1/sandboxes/:id/preview/:port/*` | `ALL` | Reverse-proxy preview tunnel into guest loopback port via `AF_VSOCK` (`CSP: sandbox` isolated) |

---

## Kubernetes Deployment & Custom Images

- **Kubernetes**: Non-root (`uid=1000`), `readOnlyRootFilesystem: true`, `drop: [ALL]` manifests in [`deploy/k8s/deployment.yaml`](deploy/k8s/deployment.yaml) and [`deploy/k8s/service.yaml`](deploy/k8s/service.yaml) — zero `/dev/kvm`, optional gVisor (`runtimeClassName: gvisor`), and S3 FUSE / JuiceFS CSI PVC wiring (`--s3-fuse-dir` + optional `--s3-fuse-rw`). See [`docs/kubernetes.md`](docs/kubernetes.md).
- **Custom Base Images & S3 Storage**: Convert any `linux/arm64` Dockerfile into an `.erofs` / `.ext4` rootfs with [`scripts/build-rootfs.sh`](scripts/build-rootfs.sh). See [`docs/custom-images.md`](docs/custom-images.md) and [`docs/architecture.md`](docs/architecture.md).

---

## Testing

```bash
npm test
```

Runs **13 suites / 29 tests**, covering SSRF IPv4/IPv6/metadata blocking, NIC-level internet policy & SNI/Host allowlist, Credential Vault origin scoping, `SandboxMesh` zero-trust TCP ACLs, `MountGuard` RO/RW + auto-create + symlink-escape defense, `S3VirtualFs` LRU/RO enforcement, `WarmPool` + disk-backed `pause/resume` snapshots, `AgentRuntime` + HITL approval gates, MCP stdio/HTTP, SSE streaming & RFC 6455 WebSocket PTY + local `xterm.js` assets, and **live real Alpine Linux 7.x `unkernel` tests** (including real `stty size` resize, real public internet + SSRF blocking, real two-VM `nc` mesh, and real `9p` RW/RO CSI mounts).

---

## License

Apache-2.0 — see [LICENSE](LICENSE).

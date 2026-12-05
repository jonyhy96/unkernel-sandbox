# 基于 `unkernel`（Wasm 托管 Linux）的 AI Agent Sandbox 架构设计

> [!IMPORTANT]
> **核心定位**：基于 [`pithings/unkernel`](https://github.com/pithings/unkernel)（将真实 **Linux 7.x 内核** 编译为 WebAssembly + `kwemu` 用户态仿真器），在 **标准无特权 K8s Pod（无需 `/dev/kvm`）** 或 **浏览器** 内，为 AI Agent 提供**完整 Linux 用户态、亚秒级冷启动、零凭据出网、支持 S3/`9p` 挂载**的高密度隔离沙箱，并在协议与核心能力上对齐 OpenSandbox。

---

## 1. 为什么选择 `unkernel` 作为 Agent 沙箱底座

相比传统虚拟化沙箱（Firecracker / Kata / Unikraft）和纯 WASI 沙箱，`unkernel` 采用**“内核原生 Wasm + 用户态软件仿真”**的分裂架构，带来了独特的工程甜点：

| 特性 | 底层机制 | 对 AI Agent 沙箱的价值 |
| :--- | :--- | :--- |
| **完整 Linux 语义** | 真实 Linux 7.x 内核（`arch/wasm` + Sv39 真实 MMU、CoW `fork`、`mmap`、`ext4`/`overlayfs`/`9p`、TCP/IP）+ `kwemu`（`aarch64`/`riscv64`） | 原生运行 `bash`、`apt`/`apk`、`git`、`python`、`node` 与未修改 ELF 二进制，Agent 生态零改造成本 |
| **零 KVM / 零特权依赖** | 运行在标准 Wasm 运行时（Node.js + JSPI `WebAssembly.Suspending`）内 | **任意 K8s 集群（含普通云主机 / Serverless Pod）开箱即用**，无需裸金属、无需嵌套虚拟化、无需特权容器 |
| **极低内存与亚秒启动** | 基础包 ~10MB，Alpine 仅需 ~48MiB Guest 内存，0.3–0.7s 进 Shell，且支持内存状态快照 | 单 Pod 高密度并发托管多会话，结合 Warm Pool / Snapshot 实现毫秒级就绪 |
| **天然零直连网卡** | Guest 无法直接触达宿主机网卡或本地文件，所有 I/O 必须经 Host SDK（`AF_VSOCK` / Wisp / `9p`）桥接 | 极易实现 **零凭据沙箱（Credential Vault）**、域名白名单、SSRF 防护与全链路审计 |
| **云边/端同构** | 同一份内核与 TypeScript SDK 同时支持 Node.js 服务端与现代浏览器 | 未来可平滑扩展到“浏览器本地零算力成本沙箱” |

> [!WARNING]
> **必须正视的技术边界**：`unkernel` 用户态指令通过 `kwemu` 仿真执行，**CPU 密集型负载通常比原生 KVM 慢 3x–30x**；且不适合运行 Playwright/Chrome 或 CUDA/GPU 任务。它最适合 **I/O 密集型（等 LLM + 调 API + 读写文件 + 中轻度脚本/测试）的 Coding Agent 与通用 Agent 运行时**；重型编译/浏览器任务建议在控制面支持按需旁路至 Kata/Firecracker Linux 沙箱。

---

## 2. 总体架构与隔离边界

### 2.1 系统分层架构（K8s 生产拓扑）

```mermaid
flowchart TB
    subgraph K8sCP["K8s 控制面 (Control Plane — 对齐 OpenSandbox API)"]
        Gateway["Sandbox API Gateway / Ingress Proxy"]
        Scheduler["Session Scheduler & Warm Pool Manager"]
        Vault["Secret Vault & Egress Policy Store"]
        ObjStore["S3 / OSS (Distro Images, Snapshots, Tenant Data)"]
        Gateway --> Scheduler
    end

    subgraph WorkerPod["普通无特权 K8s Worker Pod (无需 /dev/kvm，可选 gVisor runsc 加固)"]
        HostMgr["Sandbox Worker Host (Node.js + JSPI + Worker Threads)"]
        Broker["Host Policy Broker (LLM Proxy / Wisp Egress / Credential Injection)"]
        Bridge9p["9p Storage Bridge (S3 FUSE CSI 目录 或 直连 S3 SDK+LRU)"]
        Pool["Pre-warmed unkernel Snapshots / Instances"]

        subgraph WasmBoundary["WebAssembly 沙箱隔离边界 (1 Worker Thread = 1 Agent Session)"]
            subgraph Unkernel["unkernel.wasm (Linux 7.x Kernel + kwemu)"]
                Kernel["Linux VFS (ext4 / overlayfs / 9p) + TCP/IP + AF_VSOCK"]
                Execd["guest-execd (监听 AF_VSOCK)"]
                AgentLoop["Agent Runtime (推理循环 + 状态)"]
                ShellTools["Linux Userland (bash / python / node / git / apt)"]

                Kernel --> Execd
                Execd --> AgentLoop
                AgentLoop --> ShellTools
            end
        end

        HostMgr --> Pool
        HostMgr <== "AF_VSOCK (控制 / 流式 Exec / 文件 / LLM)" ==> Execd
        Broker <== "Wisp / 受控 Socket 桥接 (无直连网卡)" ==> Kernel
        Bridge9p <== "9p 协议挂载 (/mnt/s3)" ==> Kernel
    end

    Gateway <--> HostMgr
    Broker <--> Vault
    Bridge9p <--> ObjStore
```

### 2.2 三层纵深隔离模型

1. **第 1 层（Guest Linux 内核边界）**：Agent 内部可将“Agent 主循环进程”与“用户/模型生成的 Shell 命令”以不同 Linux UID/GID 或只读挂载点分离，避免工具误操作破坏 `guest-execd`。
2. **第 2 层（WebAssembly 线性内存与能力边界）**：整个 Linux 内核和所有用户态进程被锁死在单个 Wasm 实例的线性内存内，无法直接执行宿主机 syscall、无法访问宿主机文件系统与网络，所有外部交互必须经过 Host SDK 显式注入的 `vsock`、`9p` 与网络钩子。
3. **第 3 层（K8s 容器 / gVisor 边界）**：Worker Pod 以 non-root、只读根文件系统、drop ALL capabilities、seccomp-default 运行；**高敏多租户场景**下，可按租户分 Pod 或启用 **`RuntimeClass: gvisor`**，即便 V8/Wasm 引擎出现 0-day 逃逸也无法接触宿主机内核与其他租户。

---

## 3. 通信协议与 OpenSandbox 对齐设计

### 3.1 基于 `AF_VSOCK` 的控制与数据通道

`unkernel` 原生支持 `AF_VSOCK`（宿主侧通过 `vm.connect()` / `vm.fetch()` 与 Guest 通信）。因此在 Guest 内预装极简守护进程 **`guest-execd`** 监听固定 vsock 端口，承载全部控制面与 Agent 内部请求，**完全不依赖 Guest TCP 端口暴露**：

| vsock 端口 / 通道 | 方向 | 职责 |
| :--- | :--- | :--- |
| `port 5000` (`Control & Exec`) | Host → Guest | 对齐 OpenSandbox `execd`：执行 Shell 命令（流式 stdout/stderr/exitCode）、启动/取消 Agent Turn、健康检查、优雅 Quiesce（快照前落盘） |
| `port 5001` (`File RPC`) | Host → Guest | 高速上传/下载 `/workspace` 文件、目录列举（用于 SDK `sandbox.files.*` API） |
| `port 5002` (`LLM & MCP Proxy`) | Guest → Host | Guest 内 Agent 运行时发起 LLM 对话与外部 MCP 工具调用，由 Host Policy Broker 注入 API Key、扣减 Token 预算与触发 HITL 审批 |
| `port 5003` (`Preview Tunnel`) | Host → Guest | 对齐 OpenSandbox Ingress Gateway：将沙箱内启动的 Web/Dev Server（如 `localhost:3000`）经 `vsock` 安全反向代理给前端用户 |

### 3.2 完整 Agent Turn 执行时序

```mermaid
sequenceDiagram
    participant User as 用户 / 上游应用
    participant API as Control Plane API
    participant Broker as Worker Host & Policy Broker
    participant Execd as Guest execd (unkernel)
    participant Agent as Agent Runtime + Bash/Python

    User->>API: POST /sandboxes/{id}/turns (Prompt)
    API->>Broker: 路由至对应 Worker Pod
    Broker->>Execd: AF_VSOCK: StartTurn(prompt, budget)
    Execd->>Agent: 唤醒 Agent 主循环

    Agent->>Broker: vsock(5002): LLM Stream Request (无 API Key)
    Broker->>Broker: 注入真实 API Key + 校验 Token 预算
    Broker-->>Agent: 流式返回 ToolCall (bash / python / read /mnt/s3)

    Agent->>Agent: 在真实 Linux 用户态执行 bash/python
    Note over Agent: 读 /mnt/s3/dataset.csv -> 走 9p 到 Host S3 Bridge<br/>发 HTTP 请求 -> 走 Wisp 到 Host Egress Proxy

    Broker->>Broker: Egress 域名白名单 + SSRF 拦截 + 凭据注入
    Agent-->>Execd: 输出阶段进度与最终回复
    Execd-->>Broker: AF_VSOCK 流式回传事件
    Broker-->>User: SSE / WebSocket 实时推送 + 审计落盘
```

---

## 4. 零凭据网络出口（Egress & Credential Vault）

与 OpenSandbox 的 Egress Sidecar 思路一致，但在 `unkernel` 下**更难绕过**（无需依赖 iptables，因为 Guest 根本没有直连宿主机网络的通路）：

1. **所有 Guest TCP/IP 出网强制经由 Host 侧 Wisp / Socket Bridge 代理**。
2. **Host Policy Broker 在转发前执行四道防线**：
   - **FQDN 域名白名单 / 黑名单**：按会话策略放行（如仅允许 `pypi.org`、`registry.npmjs.org`、指定业务 API）。
   - **DNS 解析后 SSRF 拦截**：在 Host 侧解析目标域名并校验最终 IP，硬阻断所有 RFC1918 私网、K8s ClusterIP/Pod CIDR、链路本地地址（`169.254.169.254`）与环回地址，且拦截指向内网的 3xx 重定向。
   - **透明凭据注入（Credential Vault）**：Guest 请求指定托管域名时带占位符 Header（如 `Authorization: Bearer __SECRET_GITHUB__`），Host Broker 校验目标域名与路径匹配后在发出前替换为真实 Token，**真实凭据永不进入 Wasm 内存**。
   - **流量与速率限制**：限制单会话带宽、并发连接数与单次响应体大小，防止数据外泄或内存打爆。

---

## 5. 存储架构与 S3 FUSE 目录支持

### 5.1 Guest 文件系统分层

| 挂载路径 | 底层文件系统 | 读写属性 | 用途 |
| :--- | :--- | :---: | :--- |
| `/` | 只读 Distro 镜像（Alpine/Debian，支持 HTTP Range 按需拉取）+ 内存/本地 `ext4` **OverlayFS** | 读写（会话级） | 系统目录、`apt`/`apk` 装包、临时构建产物 |
| `/workspace` | 独立会话 `ext4` 虚拟磁盘（按配额分配，如 512MB–2GB） | 高频随机读写 | 代码仓库（Git）、SQLite、`pip`/`npm` 虚拟环境、Agent 产出的文件 |
| `/mnt/s3` | **`9p` 协议挂载**（对接 Host 侧 S3 Bridge） | 按租户策略（只读 / 顺序读写） | 业务数据集、共享知识库、海量对象存储目录 |

### 5.2 S3 FUSE 目录的两种落地模式

由于 `unkernel` 的 Linux 内核**原生内置 `9p` 文件系统**，S3 目录绝对**不要**在 Guest 内装 FUSE，而是由 Host 侧承接并通过 `9p` 透传：

#### 模式 A：复用现有 K8s S3 FUSE CSI（最快接入已有基础设施）
1. K8s Worker Pod 通过标准 S3 FUSE CSI（如 **AWS Mountpoint for S3 CSI**、**JuiceFS CSI** 或 `s3fs`）把存储挂载到 Pod 目录（S3 IAM Role / AK 仅存在于 CSI 节点层）。
2. Host 为每个会话计算租户隔离路径（如 `/host-s3-mount/<tenant_id>/<project>/`），通过 `unkernel` 的 **`9p` host directory mount** 映射为 Guest 的 `/mnt/s3`（可按需设 `readonly`）。
3. **Host 层安全校验**：开启严格路径规范化，拒绝符号链接逃逸出租户 Prefix。

#### 模式 B：纯用户态 `9p-to-S3` 虚拟文件服务（最轻量、免特权 CSI）
1. 在 Node.js Worker Host 中直接实现一个轻量化 **`9p2000.L` 服务端**，将 `Twalk` / `Topen` / `Tread` / `Twrite` / `Treaddir` 翻译为 S3 API（`GetObject` Range 分片读、`PutObject`、`ListObjectsV2`）。
2. 叠加 **Host 侧本地 LRU 块缓存 + 租户 Prefix 鉴权 + 访问审计日志**。
3. **优势**：K8s 集群**完全不需要安装任何 FUSE CSI 插件或特权 DaemonSet**，任意 Serverless K8s Pod 都能直接把 S3 Bucket 挂成 Linux 沙箱内的真实目录。

> [!TIP]
> **S3 读写模式最佳实践**：对象存储（无论是 FUSE 还是 `9p-to-S3`）天然不适合高频随机写和文件锁（如 `git status`、SQLite、编译链接）。建议在文档与默认模板中明确约定：`/mnt/s3` 面向大文件只读 / 顺序产出归档，随机读写代码与数据库放在 `/workspace`（`ext4`），会话结束或 Checkpoint 时增量同步回 S3。

---

## 6. K8s 部署、热池与快照（Scale-to-Zero）

### 6.1 节点与 Pod 密度规划

- **普通 Pod 即可运行**：Node.js 24+（启用 `--experimental-wasm-jspi`）或 Node.js 25/26 LTS（原生支持 `WebAssembly.Suspending`），无需 `/dev/kvm`。
- **并发模型**：每个 Worker Pod 使用 `worker_threads`（或子进程池）隔离运行 `N` 个 `unkernel` 实例（例如 4C/8G Pod 可承载 ~30–60 个休眠/轻载会话，或 ~8–16 个活跃会话，视 Guest 内存 64–256MB 配置而定）。
- **单会话资源硬隔离**：
  - 内存：为每个 `unkernel` 实例设定固定 Guest RAM 上限（如 128MB / 256MB）+ Worker 线程 `resourceLimits`。
  - CPU：单 Turn 墙钟超时 + Worker 线程 CPU 时间片监控，超限时通过 `worker.terminate()` 毫秒级硬杀，防止死循环拖垮同 Pod 其他会话。

### 6.2 Warm Pool 与快照恢复

1. **基础快照预热（Boot-from-Snapshot）**：
   - 构建期预启动标准镜像（如 `alpine-agent-base`、`debian-python-agent`）至 `guest-execd` 就绪态，利用 `unkernel` 的 **Snapshot 能力**导出内存+CPU 初始快照（固定 `cpus=1` 保持恢复一致）。
   - 新会话请求到达时直接从快照恢复并挂载租户 `/workspace` 与 `/mnt/s3`，避开完整内核冷启动。
2. **空闲休眠（Pause / Resume）**：
   - 当 Agent 等待人工审批（HITL）或空闲超过阈值（如 60s）时，触发 `Quiesce` → 导出 Guest 内存快照与 `/workspace` 增量块至对象存储 → 销毁 Worker 线程释放全部 Pod 内存。
   - 用户下一轮对话到达时，**可在任意 Worker Pod 上拉回快照继续运行**，实现无状态弹性伸缩。

---

## 7. 与 OpenSandbox 功能对齐矩阵

| 功能模块 | OpenSandbox (`alibaba/OpenSandbox`) | 基于 `unkernel` 的本方案 | 对齐策略 |
| :--- | :--- | :--- | :--- |
| **Lifecycle API & 多语言 SDK** | 创建/暂停/恢复/销毁、命令执行、文件读写 | ✅ **100% 对齐** | 控制面直接兼容 OpenSandbox OpenAPI 规范 |
| **通用 Linux Shell / `apt` / `python` / `node`** | 完整 Linux（Docker/Kata/Firecracker） | ✅ **高度对齐** | 真实 Linux 7.x 内核 + `aarch64`/`riscv64` 用户态 |
| **Egress 白名单 & Credential Vault** | Egress Sidecar 代理 | ✅ **完全对齐（更严密）** | Host Policy Broker 拦截全部 Wisp/Socket 出口 |
| **Ingress 端口预览** | Ingress Gateway | ✅ **完全对齐** | 基于 `AF_VSOCK` 反向隧道透出预览端口 |
| **K8s 无特权部署 & 浏览器端同构** | 强隔离依赖 Kata/Firecracker（需 KVM） | ✅ **显著优于** | 零 `/dev/kvm` 依赖，普通 Pod 与浏览器通用 |
| **高 CPU 计算 / 大型项目编译** | 接近原生（KVM） | ⚠️ **存在 3x–30x 仿真衰减** | 控制面按 `runtime: "unkernel" \| "kata"` 分级路由 |
| **Playwright 浏览器 / VNC / CUDA GPU** | 原生支持 | ❌ **不适合** | 保持明确边界，重型 GUI/GPU 旁路至标准微 VM |

---

## 8. 安全威胁模型与缓解清单

| 威胁场景 | 潜在风险 | 防御机制 |
| :--- | :--- | :--- |
| **Prompt Injection 窃取凭据** | 恶意网页诱导 Agent 读取环境变量或发请求外泄 Key | Guest 内零真实 Key；所有 LLM/API Key 仅由 Host Policy Broker 在外层注入 |
| **SSRF 扫描 K8s 内网 / Metadata** | Agent 执行 `curl http://169.254.169.254` 或探测集群内部 Service | Host Broker 强制 DNS 解析后校验目标 IP，硬拦截私网/ClusterIP/Metadata 与 3xx 跳转 |
| **Fork 炸弹 / 内存耗尽 / 死循环** | 生成恶意脚本拖垮同 Pod 其他会话 | Guest 内核 `pids`/内存上限 + Wasm 固定线性内存上限 + Worker 线程 CPU/墙钟超时强杀 |
| **9p 符号链接 / 路径穿越** | 恶意构造 `../../` 或 symlink 读取其他租户的 S3 FUSE 目录 | Host `9p` Bridge 强制 `openat` + `realpath` 校验在租户根 Prefix 内，拒绝越界软链 |
| **Wasm 引擎 0-day 逃逸** | 逃逸出 V8/Wasm 沙箱进入 Worker Pod | Worker Pod 强制 non-root、只读 rootfs、最小权限 seccomp；高敏租户叠加 **gVisor (`runsc`)** 或租户独享 Pod |

---

## 9. 分阶段落地路线图

### Phase 1：最小闭环 PoC（本地 Node.js 验证）
- [ ] 使用 `unkernel` Node.js SDK 跑通 `alpine` 启动、串口/命令执行与 `AF_VSOCK` 通信。
- [ ] 在 Guest 内运行极简 `guest-execd`，打通 Host ↔ Guest 的流式命令执行与文件读写。
- [ ] 实测关键指标：冷启动耗时、快照恢复耗时、常见 Agent 任务（`python` 脚本、`git`、`npm`/`pip`）的 `kwemu` 性能开销，以及 `--mount`（`9p`）挂载本地目录的吞吐表现。

### Phase 2：Agent 运行时、零凭据代理与 S3 挂载
- [ ] 搭建 **Host Policy Broker**（LLM Key 注入代理 + Wisp Egress 域名白名单 + SSRF 防护 + HITL 挂起）。
- [ ] 封装兼容 OpenSandbox 风格的 Control Plane REST API（`create` / `commands.run` / `files` / `pause` / `resume`）。
- [ ] 实现 **S3 FUSE CSI + `9p` 挂载**（或用户态 `9p-to-S3` 桥接），完成租户 Prefix 隔离与只读/缓存策略验证。

### Phase 3：K8s 生产化与规模化
- [ ] 封装无特权 K8s Worker Pod 镜像（Node.js Worker Pool + 指标暴露 + 超时强杀）与 Helm Chart。
- [ ] 上线 **Warm Pool + Snapshot 休眠恢复**（对象存储持久化），完成多租户压测与故障注入演练（重点验证 `unkernel` 长稳运行、OOM 与 Kernel Panic 隔离恢复）。
- [ ] 在控制面增加 `runtime` 路由扩展点，支持将重编译/Playwright 任务透明委派给原生 Kata/Firecracker 沙箱。

import type http from "node:http";

export type BackendMode = "auto" | "unkernel" | "mock";

export interface CustomDistroSpec {
  name: string;
  url: string;
  sha256?: string;
  size?: number;
}

export interface OciImageSpec {
  oci: string;
  auth?: { username?: string; password?: string; token?: string };
}

export interface ExecOptions {
  args?: string[];
  cwd?: string;
  user?: string | number;
  env?: Record<string, string>;
  input?: string;
  timeoutMs?: number;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
}

export interface StreamExecOptions extends ExecOptions {
  signal?: AbortSignal;
  onInit?: (info: { pid: number | null; command: string; args: string[]; startedAt: number }) => void;
  onStdout?: (text: string, event: { text: string; timestamp: number }) => void;
  onStderr?: (text: string, event: { text: string; timestamp: number }) => void;
  onExit?: (info: { exitCode: number; kind: string; signal: string | null; timedOut: boolean; durationMs: number }) => void;
  onError?: (err: { code: string; message: string }) => void;
}

export interface StreamExecResult extends ExecResult {
  pid: number | null;
  kind: string;
  signal: string | null;
  timedOut: boolean;
}

export interface PtyOptions {
  cols?: number;
  rows?: number;
  cwd?: string;
  user?: string | number;
  term?: string;
  command?: string;
  detachable?: boolean;
  sessionId?: string;
  includeToken?: boolean;
}

export interface PtyHandle {
  pid: number | null;
  pts: string | null;
  cols: number;
  rows: number;
  sessionId?: string | null;
  output: ReadableStream<Uint8Array>;
  write(data: string | Uint8Array): Promise<void>;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  close(): Promise<void>;
  ended: Promise<{ kind: string; code?: number; signal?: string }>;
}

export interface PtyClient {
  ws: WebSocket;
  ready: Promise<{ type: "ready"; pid: number | null; pts: string | null; cols: number; rows: number; sessionId: string | null; detachable: boolean }>;
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  signal(signal?: string): void;
  close(code?: number, reason?: string): void;
  onData(fn: (bytes: Uint8Array, text: string) => void): () => void;
  onExit(fn: (info: { type: "exit"; kind: string; code: number | null; signal: string | null }) => void): () => void;
}

export interface FileEntry {
  name: string;
  path: string;
  type: "file" | "directory";
}

export interface SandboxNetworkSpec {
  id: string;
  hostname?: string;
  allowedPorts?: number[];
}

export interface SandboxNetworkInfo {
  sandboxId: string;
  tenantId: string;
  networkId: string;
  hostname: string;
  fqdn: string;
  ip: string;
  allowedPorts: number[] | null;
  online: boolean;
}

export interface SandboxCreateSpec {
  id?: string;
  tenantId?: string;
  image?: string | CustomDistroSpec | OciImageSpec;
  distro?: string | CustomDistroSpec | OciImageSpec;
  memoryMiB?: number;
  cpus?: number;
  ttlMs?: number;
  snapshotId?: string;
  mounts?: Record<string, string | object>;
  internet?: boolean;
  entrypoint?: string | string[] | null;
  cmd?: string | string[];
  args?: string | string[];
  runEntrypoint?: boolean;
  env?: Record<string, string>;
  cwd?: string;
  user?: string | number;
  network?: string | SandboxNetworkSpec;
  egressPolicy?: { allowlist?: string[]; denylist?: string[] };
  metadata?: Record<string, unknown>;
}

export interface EntrypointStatus {
  argv: string[];
  pid: number | null;
  status: "running" | "exited";
  exitCode: number | null;
  signal: string | null;
  startedAt: string;
  exitedAt: string | null;
}

export interface SandboxLogsResult {
  sandboxId: string;
  entrypoint: EntrypointStatus | null;
  stdout: string;
  stderr: string;
  entries: Array<{ stream: "stdout" | "stderr"; text: string; timestamp: number }>;
}

export interface SandboxInfo {
  id: string;
  tenantId: string;
  distro: string;
  backend: string;
  status: "running" | "paused" | "stopped";
  memoryMiB: number;
  cpus: number;
  bootTimeMs: number;
  fromWarmPool: boolean;
  mounts: string[];
  internet: boolean;
  network: SandboxNetworkInfo | null;
  entrypoint: EntrypointStatus | null;
  snapshotId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  expiresAt: string | null;
}

export interface JspiDetection {
  supported: boolean;
  nodeVersion: string;
  major: number;
  hint: string;
}

export function detectJspiSupport(): JspiDetection;
export function normalizeGuestPath(targetPath: string, cwd?: string): string;
export function createBackend(mode?: BackendMode, options?: Record<string, unknown>): Promise<UnkernelBackend | MockBackend>;

export class SandboxError extends Error {
  code: string;
  statusCode: number;
  details?: Record<string, unknown>;
  constructor(message: string, code?: string, statusCode?: number, details?: Record<string, unknown>);
  toJSON(): { error: { code: string; message: string; details?: Record<string, unknown> } };
}
export class SandboxNotFoundError extends SandboxError {}
export class SandboxStateError extends SandboxError {}
export class PolicyDeniedError extends SandboxError {}
export class QuotaExceededError extends SandboxError {}
export class ExecutionTimeoutError extends SandboxError {}
export class BackendUnavailableError extends SandboxError {}

export function isOciImageReference(spec: unknown): boolean;
export function parseOciReference(rawRef: string): {
  registry: string;
  repository: string;
  reference: string;
  isDigest: boolean;
  canonical: string;
};
export class OciImageResolver {
  cacheDir: string;
  constructor(options?: {
    cacheDir?: string;
    maxImageBytes?: number;
    fetchImpl?: typeof fetch;
    insecureRegistries?: string[];
    defaultAuth?: { username?: string; password?: string; token?: string } | null;
  });
  resolve(imageSpec: string | OciImageSpec): Promise<{
    name: string;
    digest: string;
    fsType: "erofs" | "ext4";
    diskPath: string;
    sizeBytes: number;
    env: Record<string, string>;
    workingDir: string | null;
    user: string | null;
    architecture: string;
    fromCache: boolean;
  }>;
}

export class UnkernelBackend {
  name: "unkernel";
  constructor(options?: { defaultDistro?: string; defaultMemoryMiB?: number; defaultCpus?: number });
  spawn(config?: Record<string, unknown>): Promise<unknown>;
}

export class MockBackend {
  name: "mock";
  constructor(options?: { defaultDistro?: string; defaultMemoryMiB?: number; defaultCpus?: number });
  spawn(config?: Record<string, unknown>): Promise<unknown>;
}

export class SnapshotStore {
  save(snapshot: Record<string, unknown>, meta?: Record<string, unknown>): Record<string, unknown>;
  get(snapshotId: string): Record<string, unknown> | null;
  delete(snapshotId: string): boolean;
  list(): Array<Record<string, unknown>>;
}

export class WarmPool {
  constructor(backend: UnkernelBackend | MockBackend, options?: { maxPerTemplate?: number });
  prewarm(template: { distro?: string | CustomDistroSpec; memoryMiB?: number; cpus?: number }, count?: number): Promise<number>;
  acquire(config: Record<string, unknown>): Promise<{ vm: unknown; fromPool: boolean }>;
  stats(): Record<string, unknown>;
  drain(): Promise<void>;
}

export class SandboxManager {
  backend: UnkernelBackend | MockBackend;
  snapshots: SnapshotStore;
  warmPool: WarmPool;
  constructor(options: {
    backend: UnkernelBackend | MockBackend;
    maxSandboxes?: number;
    defaultTtlMs?: number;
    defaultMemoryMiB?: number;
    defaultCpus?: number;
    reaperIntervalMs?: number;
    mountGuard?: MountGuard | null;
    defaultMounts?: Record<string, unknown> | null;
    egressBroker?: EgressBroker | null;
    llmProxy?: LlmProxy | null;
    mesh?: SandboxMesh;
    defaultInternet?: boolean;
  });
  mesh: SandboxMesh;
  create(spec?: SandboxCreateSpec): Promise<SandboxInfo>;
  get(sandboxId: string): SandboxInfo;
  list(filter?: { tenantId?: string; status?: string }): SandboxInfo[];
  exec(sandboxId: string, command: string, opts?: ExecOptions): Promise<ExecResult>;
  spawnStream(sandboxId: string, command: string, opts?: ExecOptions): Promise<{
    pid: number | null;
    stdout: ReadableStream<Uint8Array>;
    stderr: ReadableStream<Uint8Array>;
    kill(signal?: string): void;
    close(): Promise<void>;
    ended: Promise<{ kind: string; code?: number; signal?: string }>;
  }>;
  spawnPty(sandboxId: string, opts?: PtyOptions): Promise<PtyHandle>;
  attachPty(sandboxId: string, sessionId: string, opts?: { cols?: number; rows?: number }): Promise<PtyHandle>;
  writeFile(sandboxId: string, filePath: string, content: string | Buffer): Promise<{ path: string; bytes: number }>;
  readFile(sandboxId: string, filePath: string): Promise<string>;
  listFiles(sandboxId: string, dirPath?: string): Promise<FileEntry[]>;
  previewFetch(sandboxId: string, port: number, reqPath?: string, init?: RequestInit): Promise<Response>;
  getLogs(sandboxId: string, opts?: { tail?: number }): SandboxLogsResult;
  subscribeLogs(sandboxId: string, onEntry: (entry: { stream: "stdout" | "stderr"; text: string; timestamp: number }) => void): () => void;
  pause(sandboxId: string): Promise<SandboxInfo>;
  resume(sandboxId: string): Promise<SandboxInfo>;
  kill(sandboxId: string): Promise<{ id: string; status: "stopped" }>;
  reapExpired(): Promise<string[]>;
  stats(): Record<string, unknown>;
  close(): Promise<void>;
}

export function isPrivateOrBlockedIp(rawIp: string): boolean;
export function assertSafeUrl(
  rawUrl: string,
  options?: { allowedProtocols?: string[]; lookup?: (hostname: string) => Promise<string[]> }
): Promise<{ url: URL; resolvedIps: string[] }>;

export class CredentialVault {
  set(name: string, spec: { value: string; allowedHosts: string[]; allowedPaths?: string[] }): void;
  delete(name: string): boolean;
  listNames(): string[];
  injectHeaders(targetUrl: URL | string, headers?: Record<string, string>): { headers: Record<string, string>; injectedSecrets: string[] };
}

export class EgressBroker {
  vault: CredentialVault;
  auditLog: Array<Record<string, unknown>>;
  constructor(options?: {
    allowlist?: string[];
    denylist?: string[];
    maxResponseBytes?: number;
    maxRedirects?: number;
    vault?: CredentialVault;
    fetchImpl?: typeof fetch;
    lookup?: (hostname: string) => Promise<string[]>;
  });
  fetch(
    rawUrl: string,
    init?: RequestInit,
    context?: { sandboxId?: string; policy?: { allowlist?: string[]; denylist?: string[] } }
  ): Promise<{ status: number; headers: Record<string, string>; body: string }>;
}

export class LlmProxy {
  constructor(options?: {
    baseUrl?: string;
    apiKey?: string;
    allowedModels?: string[];
    maxTokensPerSession?: number;
    handler?: (req: Record<string, unknown>) => Promise<Record<string, unknown>>;
    fetchImpl?: typeof fetch;
  });
  getUsage(sessionId: string): { promptTokens: number; completionTokens: number; totalTokens: number; calls: number };
  chat(sessionId: string, request: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export function normalizeNetworkSpec(
  spec: string | SandboxNetworkSpec | null | undefined,
  fallbackHostname: string
): { id: string; hostname: string; allowedPorts: number[] | null } | null;

export class SandboxMesh {
  domain: string;
  auditLog: Array<Record<string, unknown>>;
  constructor(options?: { domain?: string });
  listPeers(filter?: { tenantId?: string; networkId?: string }): SandboxNetworkInfo[];
}

export class MountGuard {
  readOnly: boolean;
  autoCreate: boolean;
  constructor(options: { baseDir: string; readOnly?: boolean; autoCreate?: boolean });
  resolveTenantPath(
    tenantId: string,
    requestedSubpath?: string,
    opts?: { readOnly?: boolean }
  ): Promise<{ hostPath: string; readOnly: boolean; tenantId: string }>;
}

export interface S3LikeClient {
  getObject(bucket: string, key: string): Promise<string | Buffer | null>;
  putObject(bucket: string, key: string, body: string | Buffer): Promise<void>;
  listObjects(bucket: string, prefix?: string): Promise<string[]>;
}

export class S3VirtualFs {
  stats: { cacheHits: number; cacheMisses: number; writes: number; reads: number };
  auditLog: Array<Record<string, unknown>>;
  constructor(options: {
    bucket: string;
    prefix?: string;
    readOnly?: boolean;
    maxCacheEntries?: number;
    maxFileBytes?: number;
    client: S3LikeClient;
  });
  readFile(relPath: string): Promise<string>;
  writeFile(relPath: string, content: string | Buffer): Promise<{ key: string; bytes: number }>;
  listDir(relPath?: string): Promise<Array<{ name: string; type: "file" | "directory" }>>;
}

export class InMemoryS3Client implements S3LikeClient {
  constructor(initialObjects?: Record<string, string>);
  getObject(bucket: string, key: string): Promise<string | null>;
  putObject(bucket: string, key: string, body: string | Buffer): Promise<void>;
  listObjects(bucket: string, prefix?: string): Promise<string[]>;
}

export class AgentRuntime {
  constructor(options: {
    manager: SandboxManager;
    llmProxy: LlmProxy;
    egressBroker?: EgressBroker | null;
    maxSteps?: number;
    approvalRequiredTools?: string[];
    requestApproval?: (ctx: { sandboxId: string; tool: string; args: Record<string, unknown> }) => Promise<boolean>;
  });
  runTurn(
    sandboxId: string,
    prompt: string,
    options?: { model?: string; maxSteps?: number; systemPrompt?: string; onEvent?: (ev: Record<string, unknown>) => void }
  ): Promise<{ sandboxId: string; answer: string; steps: number; usage: Record<string, number>; events: Array<Record<string, unknown>> }>;
}

export function createSandboxServer(options: {
  manager: SandboxManager;
  agentRuntime?: AgentRuntime | null;
  egressBroker?: EgressBroker | null;
  apiKey?: string | null;
}): http.Server;

export const MCP_TOOLS: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;

export function createRemoteManagerAdapter(options: {
  baseUrl: string;
  apiKey?: string | null;
  fetchImpl?: typeof fetch;
}): Record<string, unknown>;

export class McpServer {
  constructor(options: { manager: SandboxManager | Record<string, unknown> });
  handleMessage(msg: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  serveStdio(input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream): unknown;
}

export class Sandbox {
  id: string;
  info: SandboxInfo | null;
  commands: {
    run(command: string, opts?: ExecOptions): Promise<ExecResult>;
    stream(command: string, opts?: StreamExecOptions): Promise<StreamExecResult>;
  };
  files: {
    write(filePath: string, content: string): Promise<{ path: string; bytes: number }>;
    read(filePath: string): Promise<string>;
    list(dirPath?: string): Promise<FileEntry[]>;
  };
  agent: {
    runTurn(prompt: string, opts?: { model?: string; maxSteps?: number }): Promise<Record<string, unknown>>;
  };
  static create(options?: SandboxCreateSpec & { baseUrl?: string; apiKey?: string; fetchImpl?: typeof fetch }): Promise<Sandbox>;
  static connect(id: string, options?: { baseUrl?: string; apiKey?: string; fetchImpl?: typeof fetch }): Promise<Sandbox>;
  refresh(): Promise<SandboxInfo>;
  pause(): Promise<SandboxInfo>;
  resume(): Promise<SandboxInfo>;
  kill(): Promise<{ id: string; status: "stopped" }>;
  logs(opts?: { tail?: number }): Promise<SandboxLogsResult>;
  ptyUrl(opts?: PtyOptions): string;
  connectPty(opts?: PtyOptions & { WebSocketImpl?: typeof WebSocket }): PtyClient;
  previewFetch(port: number, reqPath?: string): Promise<Response>;
}

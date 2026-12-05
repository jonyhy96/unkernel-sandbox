import fs from "node:fs";

const VT100_SOURCE = fs
  .readFileSync(new URL("./vt100.js", import.meta.url), "utf8")
  .replace(/^export\s+class\s+/m, "class ");

/**
 * Zero-dependency, self-contained HTML5 Web Playground for unkernel-sandbox.
 * Served at GET / and GET /playground.
 */
export function renderPlaygroundHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>unkernel-sandbox — Web Playground</title>
  <style>
    :root {
      --bg: #090d16;
      --panel: #101726;
      --panel-2: #151f33;
      --panel-3: #1b2842;
      --border: #253451;
      --border-strong: #344a72;
      --text: #e6eef9;
      --muted: #8fa3bf;
      --accent: #38bdf8;
      --accent-2: #818cf8;
      --ok: #34d399;
      --warn: #fbbf24;
      --err: #f87171;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
      --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }

    * { box-sizing: border-box; }

    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      height: 100%;
    }

    body {
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }

    @media (max-width: 960px) {
      body { height: auto; min-height: 100vh; overflow: auto; }
    }

    /* Scrollbars */
    ::-webkit-scrollbar { width: 8px; height: 8px; }
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb { background: var(--border); border-radius: 4px; }
    ::-webkit-scrollbar-thumb:hover { background: var(--border-strong); }

    header {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 18px;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      flex-wrap: wrap;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    .brand-title {
      font-weight: 700;
      font-size: 15px;
      letter-spacing: -0.01em;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .brand-dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      background: linear-gradient(135deg, var(--accent), var(--accent-2));
      box-shadow: 0 0 10px rgba(56, 189, 248, 0.7);
    }

    .badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 11px;
      font-family: var(--mono);
      padding: 3px 9px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--panel-2);
      color: var(--accent);
      white-space: nowrap;
    }
    .badge.ok { color: var(--ok); border-color: rgba(52, 211, 153, 0.35); background: rgba(52, 211, 153, 0.08); }
    .badge.warn { color: var(--warn); border-color: rgba(251, 191, 36, 0.35); background: rgba(251, 191, 36, 0.08); }
    .badge.err { color: var(--err); border-color: rgba(248, 113, 113, 0.35); background: rgba(248, 113, 113, 0.08); }
    .badge.muted { color: var(--muted); }

    .header-controls {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    input, select, textarea, button {
      font-family: inherit;
      font-size: 13px;
      color: var(--text);
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 7px 10px;
      min-width: 0;
    }

    input:focus, select:focus, textarea:focus {
      outline: none;
      border-color: var(--accent);
      box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.16);
    }

    button {
      cursor: pointer;
      background: var(--panel-2);
      font-weight: 500;
      white-space: nowrap;
      transition: border-color 0.15s, background 0.15s, opacity 0.15s;
    }
    button:hover:not(:disabled) { border-color: var(--accent); background: var(--panel-3); }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    button.primary {
      background: linear-gradient(135deg, #0284c7, #4f46e5);
      border-color: transparent;
      color: #fff;
    }
    button.primary:hover:not(:disabled) { filter: brightness(1.1); background: linear-gradient(135deg, #0284c7, #4f46e5); }
    button.danger { color: var(--err); border-color: rgba(248, 113, 113, 0.35); }
    button.danger:hover:not(:disabled) { background: rgba(248, 113, 113, 0.12); border-color: var(--err); }
    button.sm { padding: 4px 9px; font-size: 12px; border-radius: 6px; }

    main {
      flex: 1 1 auto;
      display: grid;
      grid-template-columns: 336px minmax(0, 1fr);
      min-height: 0;
      overflow: hidden;
    }

    @media (max-width: 960px) {
      main { grid-template-columns: 1fr; overflow: visible; }
    }

    aside {
      background: var(--panel);
      border-right: 1px solid var(--border);
      padding: 14px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      min-height: 0;
      overflow-y: auto;
    }

    @media (max-width: 960px) {
      aside { border-right: none; border-bottom: 1px solid var(--border); }
    }

    .card {
      background: var(--panel-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px;
      min-width: 0;
    }

    .card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 10px;
      gap: 8px;
    }

    .card h3 {
      margin: 0;
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.07em;
      color: var(--muted);
    }

    .form-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
      margin-bottom: 10px;
    }

    .form-grid label {
      display: flex;
      flex-direction: column;
      gap: 4px;
      font-size: 11px;
      color: var(--muted);
      min-width: 0;
    }

    .form-grid input,
    .form-grid select {
      width: 100%;
      min-width: 0;
    }

    .sbx-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .sbx-item {
      padding: 10px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg);
      cursor: pointer;
      transition: border-color 0.15s, background 0.15s;
    }
    .sbx-item:hover { border-color: var(--border-strong); }
    .sbx-item.active {
      border-color: var(--accent);
      background: rgba(56, 189, 248, 0.05);
      box-shadow: inset 3px 0 0 var(--accent);
    }

    .sbx-top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
      margin-bottom: 5px;
    }

    .sbx-id {
      font-family: var(--mono);
      font-size: 12px;
      font-weight: 600;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .sbx-meta {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
      line-height: 1.4;
    }

    .sbx-actions {
      display: flex;
      gap: 6px;
      margin-top: 8px;
    }

    section.workspace {
      display: flex;
      flex-direction: column;
      min-width: 0;
      min-height: 0;
      padding: 14px 18px;
      gap: 12px;
      overflow: hidden;
    }

    @media (max-width: 960px) {
      section.workspace { overflow: visible; }
    }

    .workspace-header {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      border-bottom: 1px solid var(--border);
      padding-bottom: 10px;
      flex-wrap: wrap;
    }

    .tabs {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
    }

    .tab {
      background: transparent;
      border-color: transparent;
      color: var(--muted);
      padding: 6px 12px;
    }
    .tab:hover:not(:disabled) {
      color: var(--text);
      background: var(--panel-2);
      border-color: var(--border);
    }
    .tab.active {
      background: rgba(56, 189, 248, 0.14);
      border-color: rgba(56, 189, 248, 0.45);
      color: var(--accent);
    }

    .banner {
      flex: 0 0 auto;
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 9px 12px;
      border-radius: 8px;
      font-size: 12.5px;
      border: 1px solid rgba(251, 191, 36, 0.35);
      background: rgba(251, 191, 36, 0.08);
      color: var(--warn);
    }
    .banner.visible { display: flex; }

    .panel-view {
      display: none;
      flex-direction: column;
      gap: 10px;
      flex: 1 1 auto;
      min-height: 0;
      overflow: hidden;
    }
    .panel-view.active { display: flex; }
    .panel-view.scrollable { overflow-y: auto; padding-right: 2px; }

    .row {
      display: flex;
      gap: 8px;
      align-items: center;
      flex-wrap: wrap;
    }
    .row .grow { flex: 1 1 180px; min-width: 0; }

    .term-log {
      flex: 1 1 auto;
      min-height: 220px;
      overflow-y: auto;
      background: #060911;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      font-family: var(--mono);
      font-size: 12.5px;
      line-height: 1.55;
      white-space: pre-wrap;
      word-break: break-word;
    }

    .term-line { margin-bottom: 2px; }
    .term-cmd { color: var(--accent); font-weight: 600; margin-top: 6px; }
    .term-err { color: var(--err); }
    .term-ok { color: var(--ok); }
    .term-meta { color: var(--muted); font-size: 11px; }

    .mode-switch {
      display: inline-flex;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 2px;
      gap: 2px;
    }
    .mode-btn {
      background: transparent;
      border: 1px solid transparent;
      color: var(--muted);
      padding: 4px 10px;
      font-size: 12px;
      border-radius: 6px;
    }
    .mode-btn.active {
      background: rgba(56, 189, 248, 0.16);
      border-color: rgba(56, 189, 248, 0.45);
      color: var(--accent);
    }

    .pty-screen {
      flex: 1 1 auto;
      min-height: 240px;
      overflow-y: auto;
      overflow-x: auto;
      background: #05080f;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      font-family: var(--mono);
      font-size: 12.5px;
      line-height: 1.42;
      white-space: pre;
      outline: none;
      cursor: text;
    }
    .pty-screen:focus {
      border-color: var(--accent);
      box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.18);
    }
    .pty-row {
      min-height: 1.42em;
    }
    .pty-cursor-cell {
      background: var(--accent) !important;
      color: #05080f !important;
      border-radius: 2px;
    }
    .hidden { display: none !important; }

    .files-split {
      flex: 1 1 auto;
      min-height: 0;
      display: grid;
      grid-template-columns: 260px minmax(0, 1fr);
      gap: 12px;
    }

    @media (max-width: 960px) {
      .files-split { grid-template-columns: 1fr; }
    }

    .file-list {
      background: #060911;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 8px;
      overflow-y: auto;
      min-height: 220px;
      font-family: var(--mono);
      font-size: 12px;
    }

    .file-row {
      padding: 6px 9px;
      border-radius: 6px;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      border: 1px solid transparent;
    }
    .file-row:hover { background: var(--panel-2); }
    .file-row.selected {
      background: rgba(56, 189, 248, 0.12);
      border-color: rgba(56, 189, 248, 0.35);
      color: var(--accent);
    }

    .editor-pane {
      display: flex;
      flex-direction: column;
      gap: 8px;
      min-height: 0;
      min-width: 0;
    }

    textarea.code {
      flex: 1 1 auto;
      width: 100%;
      min-height: 240px;
      font-family: var(--mono);
      font-size: 12.5px;
      line-height: 1.55;
      background: #060911;
      resize: none;
    }

    .sse-feed {
      flex: 1 1 auto;
      min-height: 220px;
      overflow-y: auto;
      background: #060911;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      font-family: var(--mono);
      font-size: 12px;
    }

    .sse-item {
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--panel);
      white-space: pre-wrap;
      word-break: break-word;
    }
    .sse-item.result { border-color: rgba(52, 211, 153, 0.45); background: rgba(52, 211, 153, 0.08); }
    .sse-item.error { border-color: rgba(248, 113, 113, 0.45); background: rgba(248, 113, 113, 0.08); color: var(--err); }
    .sse-tag { font-weight: 700; color: var(--accent); margin-right: 6px; }

    .empty { color: var(--muted); font-size: 12px; padding: 8px 4px; }

    .toast-wrap {
      position: fixed;
      top: 62px;
      right: 18px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      z-index: 100;
      pointer-events: none;
    }
    .toast {
      pointer-events: auto;
      padding: 9px 14px;
      border-radius: 8px;
      font-size: 12.5px;
      background: var(--panel-3);
      border: 1px solid var(--border-strong);
      color: var(--text);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
      max-width: 360px;
    }
    .toast.ok { border-color: rgba(52, 211, 153, 0.5); color: var(--ok); }
    .toast.err { border-color: rgba(248, 113, 113, 0.5); color: var(--err); }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <div class="brand-title">
        <span class="brand-dot"></span>
        <span>unkernel-sandbox</span>
      </div>
      <span id="backendBadge" class="badge">backend: ...</span>
      <span id="llmBadge" class="badge muted">llm: ...</span>
      <span id="statsBadge" class="badge ok">running: 0</span>
    </div>
    <div class="header-controls">
      <input id="apiKeyInput" type="password" placeholder="Optional Bearer API Key" style="width: 200px" autocomplete="off" />
      <button id="refreshBtn">Refresh</button>
    </div>
  </header>

  <main>
    <aside>
      <div class="card">
        <div class="card-head">
          <h3>Launch Sandbox</h3>
          <span class="badge muted">ARM64 / Wasm</span>
        </div>
        <div class="form-grid">
          <label>
            Base Image
            <select id="distroSelect">
              <option value="alpine">alpine</option>
              <option value="debian">debian</option>
              <option value="base">base (busybox)</option>
            </select>
          </label>
          <label>
            Memory (MiB)
            <input id="memInput" type="number" value="128" min="48" max="2048" />
          </label>
          <label>
            vCPUs
            <input id="cpuInput" type="number" value="1" min="1" max="4" />
          </label>
          <label>
            Tenant ID
            <input id="tenantInput" type="text" value="default" />
          </label>
          <label>
            Mesh Network (opt-in)
            <input id="netIdInput" type="text" value="" placeholder="blank = isolated" />
          </label>
          <label>
            Mesh Hostname
            <input id="netHostInput" type="text" value="" placeholder="e.g. server" />
          </label>
          <label style="grid-column: 1 / -1">
            Internet Access (Guest eth0)
            <select id="internetSelect">
              <option value="true" selected>Enabled (SSRF-guarded public internet)</option>
              <option value="false">Disabled (air-gapped)</option>
            </select>
          </label>
        </div>
        <button id="createBtn" class="primary" style="width: 100%">+ Create Sandbox</button>
      </div>

      <div class="card" style="flex: 1 1 auto; display: flex; flex-direction: column; min-height: 180px">
        <div class="card-head">
          <h3>Sandboxes</h3>
          <span id="sbxCountBadge" class="badge muted">0</span>
        </div>
        <div id="sandboxList" class="sbx-list">
          <div class="empty">No sandboxes yet. Click "+ Create Sandbox" to boot one.</div>
        </div>
      </div>
    </aside>

    <section class="workspace">
      <div class="workspace-header">
        <div class="tabs" role="tablist">
          <button class="tab active" data-tab="terminal" role="tab">Terminal</button>
          <button class="tab" data-tab="files" role="tab">Files</button>
          <button class="tab" data-tab="agent" role="tab">Agent (SSE)</button>
          <button class="tab" data-tab="network" role="tab">Egress &amp; Preview</button>
        </div>
        <div id="selectedLabel" class="badge muted">No sandbox selected</div>
      </div>

      <div id="pausedBanner" class="banner">
        <span>This sandbox is currently <strong>paused</strong> (memory snapshotted). Resume it to run commands or edit files.</span>
        <button id="bannerResumeBtn" class="sm primary">Resume Now</button>
      </div>

      <!-- Terminal Tab -->
      <div id="tab-terminal" class="panel-view active">
        <div class="row">
          <div class="mode-switch" role="group" aria-label="Terminal mode">
            <button id="modeSseBtn" type="button" class="mode-btn active">Streaming Exec (SSE)</button>
            <button id="modePtyBtn" type="button" class="mode-btn">Live PTY (WebSocket)</button>
          </div>
          <span id="ptyStatusBadge" class="badge muted hidden">pty: disconnected</span>
          <div id="ssePresets" class="row" style="gap: 6px">
            <button class="sm preset-cmd" data-cmd="uname -a">uname -a</button>
            <button class="sm preset-cmd" data-cmd="id && pwd && ls -la">id &amp; ls</button>
            <button class="sm preset-cmd" data-cmd="wget -qO- -T 5 http://example.com | head -c 200">test internet</button>
            <button class="sm preset-cmd" data-cmd="for i in 1 2 3 4 5; do echo tick $i; sleep 0.25; done">stream ticks</button>
          </div>
          <div id="ptyControls" class="row hidden" style="gap: 6px">
            <button id="ptyConnectBtn" type="button" class="sm primary">Connect PTY</button>
            <button id="ptyDisconnectBtn" type="button" class="sm danger" disabled>Disconnect</button>
            <button id="ptyCtrlCBtn" type="button" class="sm" disabled title="Send SIGINT (Ctrl+C)">Ctrl+C</button>
            <button id="ptyCtrlDBtn" type="button" class="sm" disabled title="Send EOF (Ctrl+D)">Ctrl+D</button>
            <select id="ptySizeSelect" style="padding: 4px 8px; font-size: 12px; font-family: var(--mono)">
              <option value="80x24">80×24</option>
              <option value="100x30" selected>100×30</option>
              <option value="120x36">120×36</option>
            </select>
          </div>
          <button class="sm" id="clearTermBtn" style="margin-left: auto">Clear</button>
        </div>

        <!-- Streaming Exec (SSE) View -->
        <div id="termLog" class="term-log"></div>
        <form id="cmdForm" class="row">
          <input id="cwdInput" type="text" value="" placeholder="Default cwd (image home)" style="width: 190px; font-family: var(--mono)" title="Optional working directory (leave empty for image default)" />
          <input id="cmdInput" class="grow" type="text" placeholder="Enter Linux command — streams live via SSE (ArrowUp/Down for history)..." style="font-family: var(--mono)" autocomplete="off" />
          <button id="abortCmdBtn" type="button" class="danger hidden">Abort</button>
          <button id="runCmdBtn" type="submit" class="primary">Run (SSE)</button>
        </form>

        <!-- Live WebSocket PTY View -->
        <div id="ptyScreen" class="pty-screen hidden" tabindex="0" aria-label="Interactive PTY terminal">Click "Connect PTY" to attach an interactive Linux /dev/pts shell over WebSocket. Click inside this terminal to type directly (supports Ctrl+C, Tab, Arrow keys, Resize).</div>
        <form id="ptyInputForm" class="row hidden">
          <input id="ptySendInput" class="grow" type="text" placeholder="Type command + Enter (or click inside terminal above for raw keystrokes)..." style="font-family: var(--mono)" autocomplete="off" />
          <button id="ptySendBtn" type="submit" class="primary" disabled>Send Line</button>
        </form>
      </div>

      <!-- Files Tab -->
      <div id="tab-files" class="panel-view">
        <div class="row">
          <button id="upDirBtn" class="sm" title="Go to parent directory">↑ Up</button>
          <input id="dirInput" type="text" value="." style="width: 220px; font-family: var(--mono)" />
          <button id="listFilesBtn" class="sm">Refresh Dir</button>
          <button class="sm dir-jump" data-dir=".">~ (home)</button>
          <button class="sm dir-jump" data-dir="/">/</button>
          <button class="sm dir-jump" data-dir="/etc">/etc</button>
          <button class="sm dir-jump" data-dir="/tmp">/tmp</button>
          <button id="newFileBtn" class="sm" style="margin-left: auto">+ New File</button>
        </div>
        <div class="files-split">
          <div id="fileList" class="file-list">
            <div class="empty">Create or select a sandbox to browse files.</div>
          </div>
          <div class="editor-pane">
            <div class="row">
              <input id="filePathInput" class="grow" type="text" value="hello.txt" style="font-family: var(--mono)" />
              <button id="readFileBtn">Read</button>
              <button id="writeFileBtn" class="primary">Save File</button>
            </div>
            <textarea id="fileContentInput" class="code" placeholder="Select a file from the left or type content here and click Save File..."></textarea>
            <div id="fileStatus" class="term-meta">Ready.</div>
          </div>
        </div>
      </div>

      <!-- Agent SSE Tab -->
      <div id="tab-agent" class="panel-view">
        <div class="row">
          <span class="term-meta">Zero-credential Host LLM Proxy:</span>
          <span id="agentModeInfo" class="badge muted">checking...</span>
          <button class="sm" id="presetPromptBtn" style="margin-left: auto">Fill Sample Prompt</button>
        </div>
        <form id="agentForm" class="row">
          <input id="promptInput" class="grow" type="text" placeholder="Ask the agent to inspect /workspace or run commands inside the sandbox..." />
          <button id="runAgentBtn" type="submit" class="primary">Run Turn (SSE)</button>
        </form>
        <div id="agentFeed" class="sse-feed">
          <div class="empty">Submit a prompt to stream live Agent Turn events (turn.start → llm.response → tool.* → result).</div>
        </div>
      </div>

      <!-- Egress & Preview Tab -->
      <div id="tab-network" class="panel-view scrollable">
        <div class="card">
          <div class="card-head">
            <h3>Egress &amp; SSRF Policy Tester (Host Policy Broker)</h3>
            <span id="allowlistBadge" class="badge muted">allowlist: deny-all</span>
          </div>
          <div class="row" style="margin-bottom: 8px">
            <button class="sm egress-preset" data-url="http://169.254.169.254/latest/meta-data/">AWS Metadata SSRF</button>
            <button class="sm egress-preset" data-url="http://kubernetes.default.svc.cluster.local/api">K8s Internal DNS</button>
            <button class="sm egress-preset" data-url="https://pypi.org/simple/">External URL (pypi.org)</button>
          </div>
          <form id="egressForm" class="row">
            <input id="egressUrlInput" class="grow" type="text" value="http://169.254.169.254/latest/meta-data/" style="font-family: var(--mono)" />
            <button id="runEgressBtn" type="submit" class="primary">Test Egress</button>
          </form>
          <div id="egressLog" class="term-log" style="margin-top: 10px; min-height: 110px; max-height: 220px">Click "Test Egress" to verify SSRF blocking and domain allowlist policies.</div>
        </div>

        <div class="card">
          <div class="card-head">
            <h3>Ingress Preview Tunnel (AF_VSOCK → Guest Loopback)</h3>
            <span class="badge muted">/v1/sandboxes/:id/preview/:port/*</span>
          </div>
          <form id="previewForm" class="row">
            <input id="previewPortInput" type="number" value="3000" min="1" max="65535" style="width: 110px; font-family: var(--mono)" />
            <input id="previewPathInput" class="grow" type="text" value="/status" style="font-family: var(--mono)" />
            <button id="runPreviewBtn" type="submit" class="primary">Fetch via vsock</button>
          </form>
          <div id="previewLog" class="term-log" style="margin-top: 10px; min-height: 110px; max-height: 220px">Test proxying an HTTP request into a guest port over AF_VSOCK.</div>
        </div>
      </div>
    </section>
  </main>

  <div id="toastWrap" class="toast-wrap"></div>

  <script>
${VT100_SOURCE}
    const state = {
      selectedId: null,
      activeTab: "terminal",
      termMode: "sse",
      sandboxes: [],
      termBySandbox: Object.create(null),
      cmdHistory: [],
      cmdHistoryIdx: -1,
      selectedFilePath: null,
      stats: null,
      activeCmdAbort: null,
      pty: {
        ws: null,
        sandboxId: null,
        term: null,
        decoder: null,
        renderScheduled: false,
      },
    };

    const $ = (id) => document.getElementById(id);

    function toast(msg, kind = "info") {
      const wrap = $("toastWrap");
      const el = document.createElement("div");
      el.className = "toast" + (kind === "ok" ? " ok" : kind === "err" ? " err" : "");
      el.textContent = msg;
      wrap.appendChild(el);
      setTimeout(() => el.remove(), 3500);
    }

    function authHeaders(extra = {}) {
      const headers = { ...extra };
      const key = $("apiKeyInput").value.trim();
      if (key) headers.Authorization = "Bearer " + key;
      return headers;
    }

    async function api(method, reqPath, body) {
      const opts = {
        method,
        headers: authHeaders(body !== undefined ? { "Content-Type": "application/json" } : {}),
      };
      if (body !== undefined) opts.body = JSON.stringify(body);
      const res = await fetch(reqPath, opts);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = data?.error?.message || ("HTTP " + res.status);
        const code = data?.error?.code || "ERROR";
        throw new Error(code + ": " + msg);
      }
      return data;
    }

    function getSelectedSandbox() {
      return state.sandboxes.find((s) => s.id === state.selectedId) || null;
    }

    function getTermEntries(id) {
      const key = id || "__none__";
      if (!state.termBySandbox[key]) {
        state.termBySandbox[key] = [
          {
            cls: "term-meta",
            text: id
              ? "[connected to " + id + " — type a command or click a preset above]"
              : "Create or select a sandbox on the left to start running Linux commands.",
          },
        ];
      }
      return state.termBySandbox[key];
    }

    function renderTerminal() {
      const el = $("termLog");
      el.innerHTML = "";
      for (const entry of getTermEntries(state.selectedId)) {
        const div = document.createElement("div");
        div.className = "term-line " + (entry.cls || "");
        div.textContent = entry.text;
        el.appendChild(div);
      }
      el.scrollTop = el.scrollHeight;
    }

    function appendTerm(text, cls = "", id = state.selectedId) {
      const entries = getTermEntries(id);
      entries.push({ cls, text });
      if (id === state.selectedId) {
        const el = $("termLog");
        const div = document.createElement("div");
        div.className = "term-line " + cls;
        div.textContent = text;
        el.appendChild(div);
        el.scrollTop = el.scrollHeight;
      }
    }

    function updatePausedBanner() {
      const sbx = getSelectedSandbox();
      const paused = Boolean(sbx && sbx.status === "paused");
      $("pausedBanner").classList.toggle("visible", paused);
    }

    function selectSandbox(id) {
      const changed = state.selectedId !== id;
      if (changed && state.pty.ws && state.pty.sandboxId !== id) {
        disconnectPty();
      }
      state.selectedId = id;
      state.selectedFilePath = null;
      renderSandboxes();
      updatePausedBanner();
      renderTerminal();
      if (changed && state.activeTab === "files") {
        loadDir();
      }
    }

    async function refresh() {
      try {
        const healthRes = await fetch("/healthz");
        const health = await healthRes.json();
        $("backendBadge").textContent = "backend: " + health.backend;
        $("backendBadge").className = "badge " + (health.backend === "unkernel" ? "ok" : "warn");

        const stats = await api("GET", "/v1/stats");
        state.stats = stats;
        $("statsBadge").className = "badge ok";
        $("statsBadge").textContent =
          "running: " + stats.running + " | paused: " + stats.paused + " | pool hits: " + (stats.warmPool?.hits || 0);

        const llmMode = stats.llmMode || "unconfigured";
        $("llmBadge").textContent = "llm: " + llmMode;
        $("llmBadge").className = "badge " + (llmMode === "upstream" ? "ok" : llmMode === "custom" ? "warn" : "muted");
        $("agentModeInfo").textContent =
          llmMode === "upstream"
            ? "upstream LLM_API_KEY configured"
            : llmMode === "custom"
              ? "custom handler configured"
              : "unconfigured (set LLM_API_KEY on host)";

        const allow = stats.egressAllowlist || [];
        $("allowlistBadge").textContent =
          "allowlist: " + (allow.length > 0 ? allow.join(", ") : "deny-all");

        const list = await api("GET", "/v1/sandboxes");
        state.sandboxes = list.sandboxes || [];
        $("sbxCountBadge").textContent = String(state.sandboxes.length);

        if (state.selectedId && !state.sandboxes.some((s) => s.id === state.selectedId)) {
          state.selectedId = state.sandboxes[0]?.id || null;
        } else if (!state.selectedId && state.sandboxes.length > 0) {
          state.selectedId = state.sandboxes[0].id;
        }

        renderSandboxes();
        updatePausedBanner();
        renderTerminal();
      } catch (err) {
        $("statsBadge").textContent = err.message;
        $("statsBadge").className = "badge err";
      }
    }

    function renderSandboxes() {
      const container = $("sandboxList");
      const selected = getSelectedSandbox();
      if (selected) {
        $("selectedLabel").textContent = selected.id + " (" + selected.distro + " · " + selected.status + ")";
        $("selectedLabel").className = "badge " + (selected.status === "running" ? "ok" : "warn");
      } else {
        $("selectedLabel").textContent = "No sandbox selected";
        $("selectedLabel").className = "badge muted";
      }

      container.innerHTML = "";
      if (state.sandboxes.length === 0) {
        const empty = document.createElement("div");
        empty.className = "empty";
        empty.textContent = 'No sandboxes yet. Click "+ Create Sandbox" to boot one.';
        container.appendChild(empty);
        return;
      }

      for (const sbx of state.sandboxes) {
        const div = document.createElement("div");
        div.className = "sbx-item" + (sbx.id === state.selectedId ? " active" : "");

        const top = document.createElement("div");
        top.className = "sbx-top";
        const idSpan = document.createElement("span");
        idSpan.className = "sbx-id";
        idSpan.textContent = sbx.id;
        const stBadge = document.createElement("span");
        stBadge.className = "badge " + (sbx.status === "running" ? "ok" : "warn");
        stBadge.textContent = sbx.status;
        top.append(idSpan, stBadge);

        const meta = document.createElement("div");
        meta.className = "sbx-meta";
        const netLabel = sbx.network ? " · " + sbx.network.fqdn + " (" + sbx.network.ip + ")" : "";
        const inetLabel = sbx.internet === false ? " · air-gapped" : " · internet";
        meta.textContent =
          sbx.distro + " · " + sbx.memoryMiB + "MiB · " + sbx.cpus + " vCPU · boot " + sbx.bootTimeMs + "ms" + inetLabel + netLabel;

        const actions = document.createElement("div");
        actions.className = "sbx-actions";

        const toggleBtn = document.createElement("button");
        toggleBtn.className = "sm";
        toggleBtn.textContent = sbx.status === "running" ? "Pause" : "Resume";
        toggleBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          handleAction(sbx.id, sbx.status === "running" ? "pause" : "resume", toggleBtn);
        });

        const killBtn = document.createElement("button");
        killBtn.className = "sm danger";
        killBtn.textContent = "Kill";
        killBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          handleAction(sbx.id, "kill", killBtn);
        });

        actions.append(toggleBtn, killBtn);
        div.append(top, meta, actions);
        div.addEventListener("click", () => selectSandbox(sbx.id));
        container.appendChild(div);
      }
    }

    async function handleAction(id, act, btn) {
      if (btn) btn.disabled = true;
      try {
        if (act === "pause") {
          if (state.pty.sandboxId === id) disconnectPty();
          await api("POST", "/v1/sandboxes/" + encodeURIComponent(id) + "/pause");
          toast("Paused " + id + " (snapshot saved)", "ok");
        } else if (act === "resume") {
          await api("POST", "/v1/sandboxes/" + encodeURIComponent(id) + "/resume");
          toast("Resumed " + id, "ok");
        } else if (act === "kill") {
          if (state.pty.sandboxId === id) disconnectPty();
          await api("DELETE", "/v1/sandboxes/" + encodeURIComponent(id));
          delete state.termBySandbox[id];
          toast("Killed " + id, "ok");
        }
        await refresh();
        if (state.activeTab === "files") await loadDir();
      } catch (err) {
        toast(err.message, "err");
        appendTerm("[error] " + err.message, "term-err", id);
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    $("bannerResumeBtn").addEventListener("click", () => {
      if (state.selectedId) handleAction(state.selectedId, "resume", $("bannerResumeBtn"));
    });

    $("createBtn").addEventListener("click", async () => {
      const btn = $("createBtn");
      btn.disabled = true;
      btn.textContent = "Booting...";
      try {
        const netId = $("netIdInput").value.trim();
        const netHost = $("netHostInput").value.trim();
        const internet = $("internetSelect").value !== "false";
        const created = await api("POST", "/v1/sandboxes", {
          image: $("distroSelect").value,
          memoryMiB: Number($("memInput").value) || 128,
          cpus: Number($("cpuInput").value) || 1,
          tenantId: $("tenantInput").value.trim() || "default",
          internet,
          ...(netId ? { network: { id: netId, ...(netHost ? { hostname: netHost } : {}) } } : {}),
        });
        state.selectedId = created.id;
        appendTerm(
          "[booted " + created.id + " (" + created.distro + ", " + created.memoryMiB + "MiB, " + created.bootTimeMs + "ms)]",
          "term-ok",
          created.id
        );
        toast("Created " + created.id, "ok");
        await refresh();
        if (state.activeTab === "files") await loadDir();
      } catch (err) {
        toast(err.message, "err");
        appendTerm("[create error] " + err.message, "term-err");
      } finally {
        btn.disabled = false;
        btn.textContent = "+ Create Sandbox";
      }
    });

    $("refreshBtn").addEventListener("click", refresh);
    $("clearTermBtn").addEventListener("click", () => {
      if (state.termMode === "pty") {
        if (state.pty.term) {
          state.pty.term.reset();
          schedulePtyRender();
        }
      } else {
        state.termBySandbox[state.selectedId || "__none__"] = [];
        renderTerminal();
      }
    });

    function setTermMode(mode) {
      state.termMode = mode;
      const isPty = mode === "pty";
      $("modeSseBtn").classList.toggle("active", !isPty);
      $("modePtyBtn").classList.toggle("active", isPty);
      $("ssePresets").classList.toggle("hidden", isPty);
      $("termLog").classList.toggle("hidden", isPty);
      $("cmdForm").classList.toggle("hidden", isPty);
      $("ptyControls").classList.toggle("hidden", !isPty);
      $("ptyStatusBadge").classList.toggle("hidden", !isPty);
      $("ptyScreen").classList.toggle("hidden", !isPty);
      $("ptyInputForm").classList.toggle("hidden", !isPty);
      if (isPty) $("ptyScreen").focus();
    }

    $("modeSseBtn").addEventListener("click", () => setTermMode("sse"));
    $("modePtyBtn").addEventListener("click", () => setTermMode("pty"));

    // --- Live WebSocket PTY Terminal ---
    function parsePtySize() {
      const parts = ($("ptySizeSelect").value || "100x30").split("x");
      return { cols: Number(parts[0]) || 100, rows: Number(parts[1]) || 30 };
    }

    function updatePtyUi(connected, label = "pty: disconnected", badgeCls = "muted") {
      $("ptyStatusBadge").textContent = label;
      $("ptyStatusBadge").className = "badge " + badgeCls + (state.termMode === "pty" ? "" : " hidden");
      $("ptyConnectBtn").disabled = connected;
      $("ptyDisconnectBtn").disabled = !connected;
      $("ptyCtrlCBtn").disabled = !connected;
      $("ptyCtrlDBtn").disabled = !connected;
      $("ptySendBtn").disabled = !connected;
    }

    function schedulePtyRender() {
      if (state.pty.renderScheduled) return;
      state.pty.renderScheduled = true;
      requestAnimationFrame(() => {
        state.pty.renderScheduled = false;
        renderPtyScreen();
      });
    }

    function applyPtyChunk(rawChunk) {
      if (!state.pty.term) {
        const { cols, rows } = parsePtySize();
        state.pty.term = new VT100Emulator({
          cols,
          rows,
          onResponse: (reply) => sendPtyInput(reply),
        });
      }
      state.pty.term.write(rawChunk);
      schedulePtyRender();
    }

    function styleKeyOf(cell, isCursor) {
      if (isCursor) return "__CURSOR__";
      return (
        (cell.fg || "") + "|" + (cell.bg || "") + "|" +
        (cell.bold ? "1" : "0") + (cell.dim ? "1" : "0") +
        (cell.italic ? "1" : "0") + (cell.underline ? "1" : "0") +
        (cell.inverse ? "1" : "0")
      );
    }

    function renderGridRow(row, cursorCol) {
      const div = document.createElement("div");
      div.className = "pty-row";
      let lastContent = -1;
      for (let j = row.length - 1; j >= 0; j--) {
        const c = row[j];
        if (c.ch !== " " || c.bg || c.inverse || c.underline || j === cursorCol) {
          lastContent = j;
          break;
        }
      }
      if (lastContent === -1) {
        div.textContent = " ";
        return div;
      }

      let runText = "";
      let runKey = null;
      let runCell = null;
      let runIsCursor = false;

      const flush = () => {
        if (!runText) return;
        if (runIsCursor) {
          const span = document.createElement("span");
          span.className = "pty-cursor-cell";
          span.textContent = runText;
          div.appendChild(span);
        } else if (
          !runCell.fg && !runCell.bg && !runCell.bold && !runCell.dim &&
          !runCell.italic && !runCell.underline && !runCell.inverse
        ) {
          div.appendChild(document.createTextNode(runText));
        } else {
          const span = document.createElement("span");
          let fg = runCell.fg;
          let bg = runCell.bg;
          if (runCell.inverse) {
            const tmp = fg;
            fg = bg || "#05080f";
            bg = tmp || "#e6eef9";
          }
          if (fg) span.style.color = fg;
          if (bg) span.style.backgroundColor = bg;
          if (runCell.bold) span.style.fontWeight = "700";
          if (runCell.dim) span.style.opacity = "0.65";
          if (runCell.italic) span.style.fontStyle = "italic";
          if (runCell.underline) span.style.textDecoration = "underline";
          span.textContent = runText;
          div.appendChild(span);
        }
        runText = "";
      };

      for (let j = 0; j <= lastContent; j++) {
        const cell = row[j];
        const isCursor = j === cursorCol;
        const key = styleKeyOf(cell, isCursor);
        if (key !== runKey) {
          flush();
          runKey = key;
          runCell = cell;
          runIsCursor = isCursor;
        }
        runText += cell.ch;
      }
      flush();
      return div;
    }

    function renderPtyScreen() {
      const el = $("ptyScreen");
      const term = state.pty.term;
      if (!term) return;

      const frag = document.createDocumentFragment();
      const showCursor = Boolean(
        state.pty.ws && state.pty.ws.readyState === WebSocket.OPEN && term.cursorVisible
      );

      if (!term.inAltScreen) {
        for (let i = 0; i < term.scrollback.length; i++) {
          frag.appendChild(renderGridRow(term.scrollback[i], -1));
        }
      }

      let maxRow = term.inAltScreen ? term.rows - 1 : term.r;
      if (!term.inAltScreen) {
        for (let i = term.rows - 1; i > maxRow; i--) {
          if (term.lines[i].some((c) => c.ch !== " " || c.bg || c.inverse)) {
            maxRow = i;
            break;
          }
        }
      }

      for (let i = 0; i <= maxRow; i++) {
        const cursorCol = showCursor && i === term.r ? term.c : -1;
        frag.appendChild(renderGridRow(term.lines[i], cursorCol));
      }

      el.innerHTML = "";
      el.appendChild(frag);
      el.scrollTop = el.scrollHeight;
    }

    function disconnectPty() {
      if (state.pty.ws) {
        try {
          state.pty.ws.close(1000, "user disconnect");
        } catch {
          // ignore
        }
        state.pty.ws = null;
      }
      state.pty.sandboxId = null;
      updatePtyUi(false, "pty: disconnected", "muted");
    }

    function connectPty() {
      const sbx = getSelectedSandbox();
      if (!sbx) {
        toast("Create or select a sandbox first", "err");
        return;
      }
      if (sbx.status !== "running") {
        toast("Sandbox is paused — resume it first", "err");
        return;
      }
      disconnectPty();

      const { cols, rows } = parsePtySize();
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      const url = new URL(proto + "//" + location.host + "/v1/sandboxes/" + encodeURIComponent(sbx.id) + "/pty");
      url.searchParams.set("cols", String(cols));
      url.searchParams.set("rows", String(rows));
      const cwd = $("cwdInput").value.trim();
      if (cwd) url.searchParams.set("cwd", cwd);
      const apiKey = $("apiKeyInput").value.trim();
      if (apiKey) url.searchParams.set("token", apiKey);

      state.pty.term = new VT100Emulator({
        cols,
        rows,
        onResponse: (reply) => sendPtyInput(reply),
      });
      state.pty.decoder = new TextDecoder();
      state.pty.sandboxId = sbx.id;
      updatePtyUi(false, "pty: connecting...", "warn");

      const ws = new WebSocket(url.toString());
      ws.binaryType = "arraybuffer";
      state.pty.ws = ws;

      ws.addEventListener("message", (ev) => {
        if (typeof ev.data === "string") {
          let msg;
          try {
            msg = JSON.parse(ev.data);
          } catch {
            return;
          }
          if (msg.type === "ready") {
            updatePtyUi(
              true,
              "pty: " + (msg.pts || "pts") + " · pid " + (msg.pid ?? "?") + " · " + msg.cols + "×" + msg.rows,
              "ok"
            );
            toast("PTY attached (" + (msg.pts || "shell") + ")", "ok");
            $("ptyScreen").focus();
            renderPtyScreen();
          } else if (msg.type === "exit") {
            applyPtyChunk("\\r\\n[PTY exited: code=" + (msg.code ?? "null") + (msg.signal ? ", signal=" + msg.signal : "") + "]\\r\\n");
          }
        } else {
          const text = state.pty.decoder.decode(new Uint8Array(ev.data), { stream: true });
          applyPtyChunk(text);
        }
      });

      ws.addEventListener("error", () => {
        toast("PTY WebSocket connection error", "err");
        updatePtyUi(false, "pty: error", "err");
      });

      ws.addEventListener("close", () => {
        if (state.pty.ws === ws) {
          state.pty.ws = null;
          state.pty.sandboxId = null;
          updatePtyUi(false, "pty: disconnected", "muted");
          renderPtyScreen();
        }
      });
    }

    function sendPtyInput(data) {
      if (!state.pty.ws || state.pty.ws.readyState !== WebSocket.OPEN) return;
      state.pty.ws.send(JSON.stringify({ type: "input", data }));
    }

    $("ptyConnectBtn").addEventListener("click", connectPty);
    $("ptyDisconnectBtn").addEventListener("click", disconnectPty);
    $("ptyCtrlCBtn").addEventListener("click", () => {
      if (state.pty.ws && state.pty.ws.readyState === WebSocket.OPEN) {
        sendPtyInput("\\x03");
        $("ptyScreen").focus();
      }
    });
    $("ptyCtrlDBtn").addEventListener("click", () => {
      if (state.pty.ws && state.pty.ws.readyState === WebSocket.OPEN) {
        sendPtyInput("\\x04");
        $("ptyScreen").focus();
      }
    });
    $("ptySizeSelect").addEventListener("change", () => {
      const { cols, rows } = parsePtySize();
      if (state.pty.term) {
        state.pty.term.resize(cols, rows);
        schedulePtyRender();
      }
      if (state.pty.ws && state.pty.ws.readyState === WebSocket.OPEN) {
        state.pty.ws.send(JSON.stringify({ type: "resize", cols, rows }));
        toast("Resized PTY to " + cols + "×" + rows, "ok");
      }
    });

    $("ptyScreen").addEventListener("keydown", (e) => {
      if (!state.pty.ws || state.pty.ws.readyState !== WebSocket.OPEN) return;
      if (e.metaKey) return;
      if (e.ctrlKey && e.key.length === 1) {
        const code = e.key.toLowerCase().charCodeAt(0) - 96;
        if (code >= 1 && code <= 26) {
          e.preventDefault();
          sendPtyInput(String.fromCharCode(code));
          return;
        }
      }
      const appArrows = Boolean(state.pty.term && state.pty.term.appCursorKeys);
      const keyMap = {
        Enter: "\\r",
        Backspace: "\\x7f",
        Tab: "\\t",
        Escape: "\\x1b",
        ArrowUp: appArrows ? "\\x1bOA" : "\\x1b[A",
        ArrowDown: appArrows ? "\\x1bOB" : "\\x1b[B",
        ArrowRight: appArrows ? "\\x1bOC" : "\\x1b[C",
        ArrowLeft: appArrows ? "\\x1bOD" : "\\x1b[D",
        Home: appArrows ? "\\x1bOH" : "\\x1b[H",
        End: appArrows ? "\\x1bOF" : "\\x1b[F",
        Delete: "\\x1b[3~",
        PageUp: "\\x1b[5~",
        PageDown: "\\x1b[6~",
      };
      if (keyMap[e.key]) {
        e.preventDefault();
        sendPtyInput(keyMap[e.key]);
      } else if (e.key.length === 1 && !e.altKey) {
        e.preventDefault();
        sendPtyInput(e.key);
      }
    });

    $("ptyScreen").addEventListener("paste", (e) => {
      if (!state.pty.ws || state.pty.ws.readyState !== WebSocket.OPEN) return;
      const text = e.clipboardData?.getData("text/plain");
      if (text) {
        e.preventDefault();
        if (state.pty.term && state.pty.term.bracketedPaste) {
          sendPtyInput("\\x1b[200~" + text + "\\x1b[201~");
        } else {
          sendPtyInput(text);
        }
      }
    });

    $("ptyInputForm").addEventListener("submit", (e) => {
      e.preventDefault();
      if (!state.pty.ws || state.pty.ws.readyState !== WebSocket.OPEN) {
        toast("Connect PTY first", "err");
        return;
      }
      const val = $("ptySendInput").value;
      $("ptySendInput").value = "";
      sendPtyInput(val + "\\r");
    });

    // --- Streaming Exec (SSE) ---
    $("abortCmdBtn").addEventListener("click", () => {
      if (state.activeCmdAbort) {
        state.activeCmdAbort.abort();
        toast("Aborted streaming command", "warn");
      }
    });

    async function runCommand(cmd) {
      const sbx = getSelectedSandbox();
      if (!sbx) {
        toast("Create or select a sandbox first", "err");
        appendTerm("Create or select a sandbox first.", "term-err");
        return;
      }
      if (sbx.status !== "running") {
        toast("Sandbox is paused — resume it first", "err");
        return;
      }

      const cwd = $("cwdInput").value.trim();
      appendTerm((cwd || "~") + " $ " + cmd, "term-cmd", sbx.id);
      $("runCmdBtn").disabled = true;
      $("abortCmdBtn").classList.remove("hidden");
      const ac = new AbortController();
      state.activeCmdAbort = ac;

      const entries = getTermEntries(sbx.id);
      const outEntry = { cls: "", text: "" };
      const errEntry = { cls: "term-err", text: "" };
      let outNode = null;
      let errNode = null;

      const ensureNode = (entry, cls) => {
        if (!entries.includes(entry)) entries.push(entry);
        if (sbx.id !== state.selectedId) return null;
        const el = $("termLog");
        const div = document.createElement("div");
        div.className = "term-line " + cls;
        el.appendChild(div);
        return div;
      };

      try {
        const res = await fetch("/v1/sandboxes/" + encodeURIComponent(sbx.id) + "/commands", {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json", Accept: "text/event-stream" }),
          body: JSON.stringify({ command: cmd, ...(cwd ? { cwd } : {}) }),
          signal: ac.signal,
        });

        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error((data?.error?.code || "HTTP_" + res.status) + ": " + (data?.error?.message || "Command failed"));
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        const handleSse = (frame) => {
          let evType = "message";
          const dataLines = [];
          for (const line of frame.split(/\\r?\\n/)) {
            if (!line || line.startsWith(":")) continue;
            if (line.startsWith("event:")) evType = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
          }
          if (dataLines.length === 0) return;
          let payload;
          try {
            payload = JSON.parse(dataLines.join("\\n"));
          } catch {
            return;
          }
          if (evType === "stdout") {
            outEntry.text += payload.text || "";
            if (!outNode) outNode = ensureNode(outEntry, "");
            if (outNode) {
              outNode.textContent = outEntry.text.replace(/\\n$/, "");
              $("termLog").scrollTop = $("termLog").scrollHeight;
            }
          } else if (evType === "stderr") {
            errEntry.text += payload.text || "";
            if (!errNode) errNode = ensureNode(errEntry, "term-err");
            if (errNode) {
              errNode.textContent = errEntry.text.replace(/\\n$/, "");
              $("termLog").scrollTop = $("termLog").scrollHeight;
            }
          } else if (evType === "error") {
            appendTerm("[stream error] " + (payload.message || payload.code || "error"), "term-err", sbx.id);
          } else if (evType === "exit") {
            appendTerm(
              "[exit " + payload.exitCode + " · " + payload.durationMs + "ms" + (payload.timedOut ? " · timed out" : "") + "]",
              payload.exitCode === 0 ? "term-meta" : "term-err",
              sbx.id
            );
          }
        };

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buffer.search(/\\r?\\n\\r?\\n/)) !== -1) {
            const frame = buffer.slice(0, idx);
            const sep = buffer.slice(idx).startsWith("\\r\\n\\r\\n") ? 4 : 2;
            buffer = buffer.slice(idx + sep);
            if (frame.trim()) handleSse(frame);
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) handleSse(buffer);
      } catch (err) {
        if (err.name === "AbortError") {
          appendTerm("[aborted by client]", "term-meta", sbx.id);
        } else {
          appendTerm(err.message, "term-err", sbx.id);
          toast(err.message, "err");
        }
      } finally {
        state.activeCmdAbort = null;
        $("runCmdBtn").disabled = false;
        $("abortCmdBtn").classList.add("hidden");
      }
    }

    $("cmdForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const cmd = $("cmdInput").value.trim();
      if (!cmd) return;
      state.cmdHistory.push(cmd);
      state.cmdHistoryIdx = state.cmdHistory.length;
      $("cmdInput").value = "";
      await runCommand(cmd);
    });

    $("cmdInput").addEventListener("keydown", (e) => {
      if (e.key === "ArrowUp") {
        if (state.cmdHistory.length === 0) return;
        e.preventDefault();
        state.cmdHistoryIdx = Math.max(0, state.cmdHistoryIdx - 1);
        $("cmdInput").value = state.cmdHistory[state.cmdHistoryIdx] || "";
      } else if (e.key === "ArrowDown") {
        if (state.cmdHistory.length === 0) return;
        e.preventDefault();
        state.cmdHistoryIdx = Math.min(state.cmdHistory.length, state.cmdHistoryIdx + 1);
        $("cmdInput").value = state.cmdHistory[state.cmdHistoryIdx] || "";
      }
    });

    document.querySelectorAll(".preset-cmd").forEach((btn) => {
      btn.addEventListener("click", () => runCommand(btn.dataset.cmd));
    });

    // Files tab
    async function loadDir() {
      const sbx = getSelectedSandbox();
      const list = $("fileList");
      if (!sbx) {
        list.innerHTML = '<div class="empty">Create or select a sandbox first.</div>';
        $("fileStatus").textContent = "No sandbox selected.";
        return;
      }
      if (sbx.status !== "running") {
        list.innerHTML = '<div class="empty">Sandbox is paused. Resume it to inspect files.</div>';
        $("fileStatus").textContent = "Sandbox is paused.";
        return;
      }
      const dir = $("dirInput").value.trim() || ".";
      try {
        const res = await api(
          "GET",
          "/v1/sandboxes/" + encodeURIComponent(sbx.id) + "/files/list?path=" + encodeURIComponent(dir)
        );
        list.innerHTML = "";
        if (!res.entries || res.entries.length === 0) {
          const empty = document.createElement("div");
          empty.className = "empty";
          empty.textContent = "(empty directory — save a file on the right to create one)";
          list.appendChild(empty);
          $("fileStatus").textContent = "Listed " + dir + " (0 items)";
          return;
        }
        for (const item of res.entries) {
          const row = document.createElement("div");
          row.className = "file-row" + (item.path === state.selectedFilePath ? " selected" : "");
          const label = document.createElement("span");
          label.textContent = (item.type === "directory" ? "[dir] " : "") + item.name;
          row.appendChild(label);
          row.addEventListener("click", async () => {
            if (item.type === "directory") {
              $("dirInput").value = item.path;
              await loadDir();
            } else {
              state.selectedFilePath = item.path;
              $("filePathInput").value = item.path;
              await readCurrentFile();
              await loadDir();
            }
          });
          list.appendChild(row);
        }
        $("fileStatus").textContent = "Listed " + dir + " (" + res.entries.length + " items)";
      } catch (err) {
        $("fileStatus").textContent = "Error: " + err.message;
        toast(err.message, "err");
      }
    }

    async function readCurrentFile() {
      const sbx = getSelectedSandbox();
      if (!sbx) {
        toast("Create or select a sandbox first", "err");
        return;
      }
      const p = $("filePathInput").value.trim();
      if (!p) return;
      try {
        const res = await api(
          "GET",
          "/v1/sandboxes/" + encodeURIComponent(sbx.id) + "/files/read?path=" + encodeURIComponent(p)
        );
        $("fileContentInput").value = res.content;
        $("fileStatus").textContent = "Loaded " + p + " (" + res.content.length + " chars)";
      } catch (err) {
        $("fileStatus").textContent = "Error: " + err.message;
        toast(err.message, "err");
      }
    }

    $("upDirBtn").addEventListener("click", () => {
      const raw = $("dirInput").value.trim() || ".";
      if (raw === ".") {
        $("dirInput").value = "/";
      } else {
        const cur = raw.replace(/\\/+$/, "") || "/";
        const idx = cur.lastIndexOf("/");
        $("dirInput").value = idx <= 0 ? "/" : cur.slice(0, idx);
      }
      loadDir();
    });

    $("newFileBtn").addEventListener("click", () => {
      const dir = ($("dirInput").value.trim() || ".").replace(/\\/+$/, "");
      $("filePathInput").value = dir === "." ? "new-file.txt" : (dir === "/" ? "/new-file.txt" : dir + "/new-file.txt");
      $("fileContentInput").value = "";
      $("fileContentInput").focus();
      $("fileStatus").textContent = "Editing new file — click Save File to write.";
    });

    $("listFilesBtn").addEventListener("click", loadDir);
    document.querySelectorAll(".dir-jump").forEach((btn) => {
      btn.addEventListener("click", () => {
        $("dirInput").value = btn.dataset.dir;
        loadDir();
      });
    });
    $("readFileBtn").addEventListener("click", readCurrentFile);
    $("writeFileBtn").addEventListener("click", async () => {
      const sbx = getSelectedSandbox();
      if (!sbx) {
        toast("Create or select a sandbox first", "err");
        return;
      }
      const p = $("filePathInput").value.trim();
      if (!p) return;
      $("writeFileBtn").disabled = true;
      try {
        const res = await api("POST", "/v1/sandboxes/" + encodeURIComponent(sbx.id) + "/files/write", {
          path: p,
          content: $("fileContentInput").value,
        });
        state.selectedFilePath = res.path;
        $("fileStatus").textContent = "Saved " + res.path + " (" + res.bytes + " bytes)";
        toast("Saved " + res.path, "ok");
        await loadDir();
      } catch (err) {
        $("fileStatus").textContent = "Error: " + err.message;
        toast(err.message, "err");
      } finally {
        $("writeFileBtn").disabled = false;
      }
    });

    // Agent SSE tab
    function appendSseEvent(eventType, rawData) {
      const feed = $("agentFeed");
      let parsed = null;
      try {
        parsed = JSON.parse(rawData);
      } catch {
        parsed = rawData;
      }

      const item = document.createElement("div");
      item.className =
        "sse-item" + (eventType === "result" ? " result" : eventType === "error" ? " error" : "");

      const tag = document.createElement("span");
      tag.className = "sse-tag";
      tag.textContent = "[" + eventType + "]";
      item.appendChild(tag);

      let summary = "";
      if (eventType === "result" && parsed && typeof parsed === "object") {
        summary =
          (parsed.answer || "(empty answer)") +
          "\\n(steps=" + parsed.steps + ", totalTokens=" + (parsed.usage?.totalTokens ?? 0) + ")";
      } else if (eventType === "error" && parsed && typeof parsed === "object") {
        summary = (parsed.code || "ERROR") + ": " + (parsed.message || "");
      } else if (typeof parsed === "object" && parsed !== null) {
        const { timestamp: _t, sandboxId: _s, type: _ty, ...rest } = parsed;
        summary = JSON.stringify(rest);
      } else {
        summary = String(parsed);
      }

      item.appendChild(document.createTextNode(summary));
      feed.appendChild(item);
      feed.scrollTop = feed.scrollHeight;
    }

    $("presetPromptBtn").addEventListener("click", () => {
      $("promptInput").value = "Inspect /workspace and check the Linux kernel version.";
      $("promptInput").focus();
    });

    $("agentForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const sbx = getSelectedSandbox();
      if (!sbx) {
        toast("Create or select a sandbox first", "err");
        return;
      }
      if (sbx.status !== "running") {
        toast("Sandbox is paused — resume it first", "err");
        return;
      }
      const prompt = $("promptInput").value.trim();
      if (!prompt) {
        toast("Enter a prompt first", "err");
        return;
      }

      const feed = $("agentFeed");
      feed.innerHTML = "";
      $("runAgentBtn").disabled = true;
      try {
        const res = await fetch("/v1/sandboxes/" + encodeURIComponent(sbx.id) + "/turns", {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json", Accept: "text/event-stream" }),
          body: JSON.stringify({ prompt }),
        });

        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          appendSseEvent("error", JSON.stringify(data?.error || { code: "HTTP_" + res.status, message: "Request failed" }));
          return;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split("\\n\\n");
          buffer = frames.pop() || "";

          for (const frame of frames) {
            let evType = "message";
            const dataLines = [];
            for (const line of frame.split("\\n")) {
              if (line.startsWith("event:")) evType = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            if (dataLines.length > 0) {
              appendSseEvent(evType, dataLines.join("\\n"));
            }
          }
        }
      } catch (err) {
        appendSseEvent("error", JSON.stringify({ code: "NETWORK_ERROR", message: err.message }));
      } finally {
        $("runAgentBtn").disabled = false;
      }
    });

    // Egress tester
    document.querySelectorAll(".egress-preset").forEach((btn) => {
      btn.addEventListener("click", () => {
        $("egressUrlInput").value = btn.dataset.url;
      });
    });

    $("egressForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const sbx = getSelectedSandbox();
      if (!sbx) {
        toast("Create or select a sandbox first", "err");
        $("egressLog").textContent = "Create or select a sandbox first.";
        return;
      }
      const url = $("egressUrlInput").value.trim();
      if (!url) return;
      $("runEgressBtn").disabled = true;
      $("egressLog").textContent = "Testing " + url + "...";
      try {
        const res = await api("POST", "/v1/sandboxes/" + encodeURIComponent(sbx.id) + "/egress/fetch", { url });
        $("egressLog").textContent = "ALLOWED (HTTP " + res.status + ")\\n\\n" + (res.body || "").slice(0, 1000);
      } catch (err) {
        $("egressLog").textContent = "BLOCKED — " + err.message;
      } finally {
        $("runEgressBtn").disabled = false;
      }
    });

    // Preview AF_VSOCK tunnel tester
    $("previewForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const sbx = getSelectedSandbox();
      if (!sbx) {
        toast("Create or select a sandbox first", "err");
        $("previewLog").textContent = "Create or select a sandbox first.";
        return;
      }
      const port = Number($("previewPortInput").value) || 3000;
      const reqPath = $("previewPathInput").value.trim() || "/";
      const clean = reqPath.startsWith("/") ? reqPath : "/" + reqPath;
      $("runPreviewBtn").disabled = true;
      $("previewLog").textContent = "Fetching guest :" + port + clean + " via AF_VSOCK...";
      try {
        const res = await fetch(
          "/v1/sandboxes/" + encodeURIComponent(sbx.id) + "/preview/" + port + clean,
          { headers: authHeaders() }
        );
        const text = await res.text();
        $("previewLog").textContent = "HTTP " + res.status + "\\n\\n" + text;
      } catch (err) {
        $("previewLog").textContent = "ERROR — " + err.message;
      } finally {
        $("runPreviewBtn").disabled = false;
      }
    });

    // Tab switching
    document.querySelectorAll(".tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        state.activeTab = tab.dataset.tab;
        document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
        document.querySelectorAll(".panel-view").forEach((v) => v.classList.remove("active"));
        tab.classList.add("active");
        $("tab-" + tab.dataset.tab).classList.add("active");
        if (state.activeTab === "files") loadDir();
      });
    });

    refresh();
  </script>
</body>
</html>`;
}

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
      --bg: #0b0f17;
      --panel: #111827;
      --panel-2: #161f31;
      --border: #243047;
      --text: #e5edf7;
      --muted: #8ea0b8;
      --accent: #38bdf8;
      --accent-2: #818cf8;
      --ok: #34d399;
      --warn: #fbbf24;
      --err: #f87171;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      min-height: 100vh;
      display: flex;
      flex-direction: column;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 20px;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      flex-wrap: wrap;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      font-weight: 700;
      font-size: 16px;
      letter-spacing: -0.01em;
    }
    .badge {
      font-size: 11px;
      font-family: var(--mono);
      padding: 3px 8px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--panel-2);
      color: var(--accent);
    }
    .badge.ok { color: var(--ok); border-color: rgba(52, 211, 153, 0.35); }
    .badge.warn { color: var(--warn); border-color: rgba(251, 191, 36, 0.35); }
    .badge.err { color: var(--err); border-color: rgba(248, 113, 113, 0.35); }
    .header-controls {
      display: flex;
      align-items: center;
      gap: 10px;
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
    }
    input:focus, select:focus, textarea:focus {
      outline: none;
      border-color: var(--accent);
    }
    button {
      cursor: pointer;
      background: var(--panel-2);
      font-weight: 500;
      transition: border-color 0.15s, background 0.15s;
    }
    button:hover { border-color: var(--accent); }
    button.primary {
      background: linear-gradient(135deg, #0284c7, #4f46e5);
      border-color: transparent;
      color: #fff;
    }
    button.primary:hover { filter: brightness(1.1); }
    button.danger { color: var(--err); border-color: rgba(248, 113, 113, 0.35); }
    button.sm { padding: 4px 8px; font-size: 12px; }
    main {
      flex: 1;
      display: grid;
      grid-template-columns: 320px 1fr;
      min-height: 0;
    }
    @media (max-width: 900px) {
      main { grid-template-columns: 1fr; }
    }
    aside {
      background: var(--panel);
      border-right: 1px solid var(--border);
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 14px;
      overflow-y: auto;
    }
    .card {
      background: var(--panel-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px;
    }
    .card h3 {
      margin: 0 0 10px 0;
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
    }
    .form-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
      margin-bottom: 10px;
    }
    .form-grid label {
      display: flex;
      flex-direction: column;
      gap: 4px;
      font-size: 11px;
      color: var(--muted);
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
    }
    .sbx-item.active { border-color: var(--accent); box-shadow: 0 0 0 1px rgba(56, 189, 248, 0.25); }
    .sbx-top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 4px;
    }
    .sbx-id { font-family: var(--mono); font-size: 12px; font-weight: 600; }
    .sbx-meta { font-size: 11px; color: var(--muted); font-family: var(--mono); }
    .sbx-actions { display: flex; gap: 6px; margin-top: 8px; }
    section.workspace {
      display: flex;
      flex-direction: column;
      min-width: 0;
      padding: 16px;
      gap: 12px;
    }
    .tabs {
      display: flex;
      gap: 8px;
      border-bottom: 1px solid var(--border);
      padding-bottom: 10px;
    }
    .tab.active {
      background: rgba(56, 189, 248, 0.14);
      border-color: var(--accent);
      color: var(--accent);
    }
    .panel-view { display: none; flex-direction: column; gap: 12px; flex: 1; min-height: 0; }
    .panel-view.active { display: flex; }
    .term-log {
      flex: 1;
      min-height: 320px;
      max-height: 55vh;
      overflow-y: auto;
      background: #060910;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px;
      font-family: var(--mono);
      font-size: 12.5px;
      line-height: 1.5;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .term-cmd { color: var(--accent); font-weight: 600; }
    .term-err { color: var(--err); }
    .term-meta { color: var(--muted); font-size: 11px; }
    .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .row input.grow { flex: 1; min-width: 180px; }
    .files-split {
      display: grid;
      grid-template-columns: 240px 1fr;
      gap: 12px;
      flex: 1;
    }
    @media (max-width: 900px) { .files-split { grid-template-columns: 1fr; } }
    .file-list {
      background: #060910;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px;
      min-height: 280px;
      font-family: var(--mono);
      font-size: 12px;
    }
    .file-row {
      padding: 6px 8px;
      border-radius: 6px;
      cursor: pointer;
      display: flex;
      justify-content: space-between;
    }
    .file-row:hover { background: var(--panel-2); }
    textarea.code {
      width: 100%;
      min-height: 240px;
      font-family: var(--mono);
      font-size: 12.5px;
      line-height: 1.5;
      resize: vertical;
    }
    .empty { color: var(--muted); font-size: 12px; padding: 8px 0; }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <span>unkernel-sandbox</span>
      <span id="backendBadge" class="badge">backend: ...</span>
      <span id="statsBadge" class="badge ok">running: 0</span>
    </div>
    <div class="header-controls">
      <input id="apiKeyInput" type="password" placeholder="Optional Bearer API Key" style="width: 210px" />
      <button id="refreshBtn">Refresh</button>
    </div>
  </header>

  <main>
    <aside>
      <div class="card">
        <h3>Launch Sandbox</h3>
        <div class="form-grid">
          <label>
            Base Image (ARM64)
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
        </div>
        <button id="createBtn" class="primary" style="width: 100%">+ Create Sandbox</button>
      </div>

      <div class="card" style="flex: 1">
        <h3>Sandboxes</h3>
        <div id="sandboxList" class="sbx-list">
          <div class="empty">No active sandboxes yet. Click "+ Create Sandbox".</div>
        </div>
      </div>
    </aside>

    <section class="workspace">
      <div class="row" style="justify-content: space-between">
        <div class="tabs">
          <button class="tab active" data-tab="terminal">Terminal</button>
          <button class="tab" data-tab="files">Files (/workspace)</button>
          <button class="tab" data-tab="agent">Agent &amp; Egress</button>
        </div>
        <div id="selectedLabel" class="badge">No sandbox selected</div>
      </div>

      <!-- Terminal Tab -->
      <div id="tab-terminal" class="panel-view active">
        <div class="row">
          <span class="term-meta">Quick commands:</span>
          <button class="sm preset-cmd" data-cmd="uname -a">uname -a</button>
          <button class="sm preset-cmd" data-cmd="pwd && ls -la /workspace">ls /workspace</button>
          <button class="sm preset-cmd" data-cmd="echo hello-unkernel > /workspace/demo.txt && cat /workspace/demo.txt">write &amp; cat</button>
          <button class="sm preset-cmd" data-cmd="env">env</button>
          <button class="sm" id="clearTermBtn" style="margin-left: auto">Clear</button>
        </div>
        <div id="termLog" class="term-log">Select or create a sandbox to run Linux commands inside unkernel.\n</div>
        <form id="cmdForm" class="row">
          <input id="cwdInput" type="text" value="/workspace" style="width: 140px; font-family: var(--mono)" />
          <input id="cmdInput" class="grow" type="text" placeholder="Enter shell command (e.g. uname -a)" style="font-family: var(--mono)" />
          <button type="submit" class="primary">Run</button>
        </form>
      </div>

      <!-- Files Tab -->
      <div id="tab-files" class="panel-view">
        <div class="row">
          <input id="dirInput" type="text" value="/workspace" style="width: 220px; font-family: var(--mono)" />
          <button id="listFilesBtn">List Directory</button>
        </div>
        <div class="files-split">
          <div id="fileList" class="file-list">
            <div class="empty">Click "List Directory" to browse sandbox files.</div>
          </div>
          <div style="display: flex; flex-direction: column; gap: 8px">
            <div class="row">
              <input id="filePathInput" class="grow" type="text" value="/workspace/hello.txt" style="font-family: var(--mono)" />
              <button id="readFileBtn">Read</button>
              <button id="writeFileBtn" class="primary">Save File</button>
            </div>
            <textarea id="fileContentInput" class="code" placeholder="File content..."></textarea>
            <div id="fileStatus" class="term-meta"></div>
          </div>
        </div>
      </div>

      <!-- Agent & Egress Tab -->
      <div id="tab-agent" class="panel-view">
        <div class="card">
          <h3>Agent Turn (SSE Streaming via Host Zero-Credential LLM Proxy)</h3>
          <form id="agentForm" class="row">
            <input id="promptInput" class="grow" type="text" placeholder="Ask the sandboxed agent to inspect /workspace or run a task..." />
            <button type="submit" class="primary">Run Turn (SSE)</button>
          </form>
          <div id="agentLog" class="term-log" style="margin-top: 10px; min-height: 160px; max-height: 26vh"></div>
        </div>

        <div class="card">
          <h3>Egress &amp; SSRF Policy Tester (Host Policy Broker)</h3>
          <div class="row" style="margin-bottom: 8px">
            <button class="sm egress-preset" data-url="http://169.254.169.254/latest/meta-data/">Test AWS Metadata SSRF</button>
            <button class="sm egress-preset" data-url="http://kubernetes.default.svc.cluster.local/api">Test K8s Internal DNS</button>
            <button class="sm egress-preset" data-url="https://pypi.org/simple/">Test Allowlisted URL</button>
          </div>
          <form id="egressForm" class="row">
            <input id="egressUrlInput" class="grow" type="text" value="http://169.254.169.254/latest/meta-data/" style="font-family: var(--mono)" />
            <button type="submit" class="primary">Test Egress</button>
          </form>
          <div id="egressLog" class="term-log" style="margin-top: 10px; min-height: 110px; max-height: 20vh"></div>
        </div>
      </div>
    </section>
  </main>

  <script>
    const state = { selectedId: null, sandboxes: [] };

    const $ = (id) => document.getElementById(id);

    function authHeaders(extra = {}) {
      const headers = { ...extra };
      const key = $("apiKeyInput").value.trim();
      if (key) headers.Authorization = "Bearer " + key;
      return headers;
    }

    async function api(method, path, body) {
      const opts = {
        method,
        headers: authHeaders(body !== undefined ? { "Content-Type": "application/json" } : {}),
      };
      if (body !== undefined) opts.body = JSON.stringify(body);
      const res = await fetch(path, opts);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = data?.error?.message || ("HTTP " + res.status);
        const code = data?.error?.code || "ERROR";
        throw new Error(code + ": " + msg);
      }
      return data;
    }

    function appendTerm(html) {
      const el = $("termLog");
      el.innerHTML += html;
      el.scrollTop = el.scrollHeight;
    }

    function escapeHtml(str) {
      return String(str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
    }

    async function refresh() {
      try {
        const health = await (await fetch("/healthz")).json();
        $("backendBadge").textContent = "backend: " + health.backend;
        const stats = await api("GET", "/v1/stats");
        $("statsBadge").textContent =
          "running: " + stats.running + " | paused: " + stats.paused + " | pool hits: " + (stats.warmPool?.hits || 0);
        const list = await api("GET", "/v1/sandboxes");
        state.sandboxes = list.sandboxes || [];
        if (state.selectedId && !state.sandboxes.some((s) => s.id === state.selectedId)) {
          state.selectedId = state.sandboxes[0]?.id || null;
        } else if (!state.selectedId && state.sandboxes.length > 0) {
          state.selectedId = state.sandboxes[0].id;
        }
        renderSandboxes();
      } catch (err) {
        $("statsBadge").textContent = err.message;
        $("statsBadge").className = "badge err";
      }
    }

    function renderSandboxes() {
      const container = $("sandboxList");
      $("selectedLabel").textContent = state.selectedId ? "Selected: " + state.selectedId : "No sandbox selected";
      if (state.sandboxes.length === 0) {
        container.innerHTML = '<div class="empty">No active sandboxes yet. Click "+ Create Sandbox".</div>';
        return;
      }
      container.innerHTML = "";
      for (const sbx of state.sandboxes) {
        const div = document.createElement("div");
        div.className = "sbx-item" + (sbx.id === state.selectedId ? " active" : "");
        const statusCls = sbx.status === "running" ? "ok" : "warn";
        div.innerHTML =
          '<div class="sbx-top">' +
            '<span class="sbx-id">' + escapeHtml(sbx.id) + "</span>" +
            '<span class="badge ' + statusCls + '">' + escapeHtml(sbx.status) + "</span>" +
          "</div>" +
          '<div class="sbx-meta">' +
            escapeHtml(sbx.distro) + " · " + sbx.memoryMiB + "MiB · " + sbx.cpus + " vCPU · boot " + sbx.bootTimeMs + "ms" +
          "</div>" +
          '<div class="sbx-actions">' +
            (sbx.status === "running"
              ? '<button class="sm" data-act="pause">Pause</button>'
              : '<button class="sm" data-act="resume">Resume</button>') +
            '<button class="sm danger" data-act="kill">Kill</button>' +
          "</div>";

        div.addEventListener("click", (e) => {
          const act = e.target?.dataset?.act;
          if (!act) {
            state.selectedId = sbx.id;
            renderSandboxes();
            return;
          }
          e.stopPropagation();
          handleAction(sbx.id, act);
        });
        container.appendChild(div);
      }
    }

    async function handleAction(id, act) {
      try {
        if (act === "pause") await api("POST", "/v1/sandboxes/" + encodeURIComponent(id) + "/pause");
        if (act === "resume") await api("POST", "/v1/sandboxes/" + encodeURIComponent(id) + "/resume");
        if (act === "kill") await api("DELETE", "/v1/sandboxes/" + encodeURIComponent(id));
        await refresh();
      } catch (err) {
        appendTerm('<span class="term-err">[error] ' + escapeHtml(err.message) + "</span>\\n");
      }
    }

    $("createBtn").addEventListener("click", async () => {
      try {
        const created = await api("POST", "/v1/sandboxes", {
          image: $("distroSelect").value,
          memoryMiB: Number($("memInput").value) || 128,
          cpus: Number($("cpuInput").value) || 1,
          tenantId: $("tenantInput").value.trim() || "default",
        });
        state.selectedId = created.id;
        appendTerm(
          '<span class="term-meta">[created ' + escapeHtml(created.id) + " (" + escapeHtml(created.distro) + ", boot " + created.bootTimeMs + "ms)]</span>\\n"
        );
        await refresh();
      } catch (err) {
        appendTerm('<span class="term-err">[create error] ' + escapeHtml(err.message) + "</span>\\n");
      }
    });

    $("refreshBtn").addEventListener("click", refresh);
    $("clearTermBtn").addEventListener("click", () => { $("termLog").innerHTML = ""; });

    async function runCommand(cmd) {
      if (!state.selectedId) {
        appendTerm('<span class="term-err">Create or select a sandbox first.</span>\\n');
        return;
      }
      appendTerm('<span class="term-cmd">$ ' + escapeHtml(cmd) + "</span>\\n");
      try {
        const res = await api("POST", "/v1/sandboxes/" + encodeURIComponent(state.selectedId) + "/commands", {
          command: cmd,
          cwd: $("cwdInput").value.trim() || "/workspace",
        });
        if (res.stdout) appendTerm(escapeHtml(res.stdout));
        if (res.stderr) appendTerm('<span class="term-err">' + escapeHtml(res.stderr) + "</span>");
        appendTerm('<span class="term-meta">[exit ' + res.exitCode + " · " + res.durationMs + "ms]</span>\\n");
      } catch (err) {
        appendTerm('<span class="term-err">' + escapeHtml(err.message) + "</span>\\n");
      }
    }

    $("cmdForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const cmd = $("cmdInput").value.trim();
      if (!cmd) return;
      $("cmdInput").value = "";
      await runCommand(cmd);
    });

    document.querySelectorAll(".preset-cmd").forEach((btn) => {
      btn.addEventListener("click", () => runCommand(btn.dataset.cmd));
    });

    // Files tab
    async function loadDir() {
      if (!state.selectedId) return;
      const dir = $("dirInput").value.trim() || "/workspace";
      try {
        const res = await api("GET", "/v1/sandboxes/" + encodeURIComponent(state.selectedId) + "/files/list?path=" + encodeURIComponent(dir));
        const list = $("fileList");
        if (!res.entries || res.entries.length === 0) {
          list.innerHTML = '<div class="empty">(empty directory)</div>';
          return;
        }
        list.innerHTML = "";
        for (const item of res.entries) {
          const row = document.createElement("div");
          row.className = "file-row";
          row.innerHTML = "<span>" + (item.type === "directory" ? "📁 " : "📄 ") + escapeHtml(item.name) + "</span>";
          row.addEventListener("click", async () => {
            if (item.type === "directory") {
              $("dirInput").value = item.path;
              await loadDir();
            } else {
              $("filePathInput").value = item.path;
              await readCurrentFile();
            }
          });
          list.appendChild(row);
        }
      } catch (err) {
        $("fileStatus").textContent = "Error: " + err.message;
      }
    }

    async function readCurrentFile() {
      if (!state.selectedId) return;
      const p = $("filePathInput").value.trim();
      try {
        const res = await api("GET", "/v1/sandboxes/" + encodeURIComponent(state.selectedId) + "/files/read?path=" + encodeURIComponent(p));
        $("fileContentInput").value = res.content;
        $("fileStatus").textContent = "Loaded " + p;
      } catch (err) {
        $("fileStatus").textContent = "Error: " + err.message;
      }
    }

    $("listFilesBtn").addEventListener("click", loadDir);
    $("readFileBtn").addEventListener("click", readCurrentFile);
    $("writeFileBtn").addEventListener("click", async () => {
      if (!state.selectedId) return;
      const p = $("filePathInput").value.trim();
      try {
        const res = await api("POST", "/v1/sandboxes/" + encodeURIComponent(state.selectedId) + "/files/write", {
          path: p,
          content: $("fileContentInput").value,
        });
        $("fileStatus").textContent = "Saved " + res.path + " (" + res.bytes + " bytes)";
        await loadDir();
      } catch (err) {
        $("fileStatus").textContent = "Error: " + err.message;
      }
    });

    // Agent SSE tab
    $("agentForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!state.selectedId) return;
      const prompt = $("promptInput").value.trim();
      if (!prompt) return;
      $("agentLog").textContent = "[connecting SSE stream...]\\n";
      try {
        const res = await fetch("/v1/sandboxes/" + encodeURIComponent(state.selectedId) + "/turns", {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json", Accept: "text/event-stream" }),
          body: JSON.stringify({ prompt }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          $("agentLog").textContent += "[error] " + (data?.error?.message || res.status) + "\\n";
          return;
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          $("agentLog").textContent += decoder.decode(value, { stream: true });
          $("agentLog").scrollTop = $("agentLog").scrollHeight;
        }
      } catch (err) {
        $("agentLog").textContent += "[error] " + err.message + "\\n";
      }
    });

    // Egress tester
    document.querySelectorAll(".egress-preset").forEach((btn) => {
      btn.addEventListener("click", () => { $("egressUrlInput").value = btn.dataset.url; });
    });
    $("egressForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!state.selectedId) {
        $("egressLog").textContent = "Create or select a sandbox first.";
        return;
      }
      const url = $("egressUrlInput").value.trim();
      $("egressLog").textContent = "Testing " + url + "...\\n";
      try {
        const res = await api("POST", "/v1/sandboxes/" + encodeURIComponent(state.selectedId) + "/egress/fetch", { url });
        $("egressLog").textContent = "ALLOWED (" + res.status + ")\\n" + (res.body || "").slice(0, 800);
      } catch (err) {
        $("egressLog").textContent = "BLOCKED — " + err.message;
      }
    });

    // Tab switching
    document.querySelectorAll(".tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
        document.querySelectorAll(".panel-view").forEach((v) => v.classList.remove("active"));
        tab.classList.add("active");
        $("tab-" + tab.dataset.tab).classList.add("active");
      });
    });

    refresh();
  </script>
</body>
</html>`;
}

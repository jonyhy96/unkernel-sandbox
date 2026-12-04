import { PolicyDeniedError } from "../core/errors.js";

const DEFAULT_TOOL_SCHEMAS = [
  {
    type: "function",
    function: {
      name: "shell_exec",
      description: "Execute a shell command inside the isolated unkernel Linux sandbox.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string" },
          cwd: { type: "string" },
          timeoutMs: { type: "number" },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a UTF-8 file from the sandbox filesystem.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Write UTF-8 content to a file inside the sandbox filesystem.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List files and directories inside the sandbox.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "http_fetch",
      description: "Fetch an allowlisted external URL via the host zero-credential egress broker.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string" },
          method: { type: "string" },
          headers: { type: "object" },
          body: { type: "string" },
        },
        required: ["url"],
      },
    },
  },
];

/**
 * Runs a full AI Agent reasoning loop against an isolated sandbox session:
 * - LLM calls go through the host-side zero-credential LlmProxy
 * - Tools execute inside the sandbox (shell / files) or via EgressBroker
 * - Supports HITL (Human-in-the-Loop) approval gates for high-risk actions
 * - Emits structured events for SSE streaming and audit trails
 */
export class AgentRuntime {
  /**
   * @param {object} options
   * @param {object} options.manager - SandboxManager
   * @param {object} options.llmProxy - LlmProxy
   * @param {object} [options.egressBroker] - EgressBroker
   * @param {number} [options.maxSteps]
   * @param {string[]} [options.approvalRequiredTools]
   * @param {Function} [options.requestApproval] - async ({ sandboxId, tool, args }) => boolean
   */
  constructor(options) {
    this.manager = options.manager;
    this.llmProxy = options.llmProxy;
    this.egressBroker = options.egressBroker || null;
    this.maxSteps = options.maxSteps ?? 12;
    this.approvalRequiredTools = new Set(options.approvalRequiredTools || []);
    this.requestApproval = options.requestApproval || null;
    /** @type {Map<string, Array<object>>} */
    this._histories = new Map();
  }

  getHistory(sandboxId) {
    return this._histories.get(sandboxId) || [];
  }

  clearHistory(sandboxId) {
    this._histories.delete(sandboxId);
  }

  async _dispatchTool(sandboxId, toolName, args, emit) {
    if (this.approvalRequiredTools.has(toolName)) {
      emit({ type: "tool.approval_requested", tool: toolName, args });
      if (!this.requestApproval) {
        throw new PolicyDeniedError(
          `Tool '${toolName}' requires HITL approval, but no approval handler is configured`
        );
      }
      const approved = await this.requestApproval({ sandboxId, tool: toolName, args });
      emit({ type: "tool.approval_decision", tool: toolName, approved: Boolean(approved) });
      if (!approved) {
        return { ok: false, error: `Action '${toolName}' was rejected by human reviewer` };
      }
    }

    emit({ type: "tool.start", tool: toolName, args });

    try {
      let data;
      switch (toolName) {
        case "shell_exec":
          data = await this.manager.exec(sandboxId, args.command, {
            cwd: args.cwd,
            timeoutMs: args.timeoutMs,
          });
          break;
        case "read_file":
          data = { path: args.path, content: await this.manager.readFile(sandboxId, args.path) };
          break;
        case "write_file":
          data = await this.manager.writeFile(sandboxId, args.path, args.content);
          break;
        case "list_files":
          data = { entries: await this.manager.listFiles(sandboxId, args.path || "/workspace") };
          break;
        case "http_fetch":
          if (!this.egressBroker) {
            throw new PolicyDeniedError("Outbound http_fetch is disabled (no EgressBroker configured)");
          }
          data = await this.egressBroker.fetch(
            args.url,
            { method: args.method || "GET", headers: args.headers || {}, body: args.body },
            { sandboxId }
          );
          break;
        default:
          return { ok: false, error: `Unknown tool '${toolName}'` };
      }
      const result = { ok: true, data };
      emit({ type: "tool.result", tool: toolName, ok: true });
      return result;
    } catch (err) {
      const result = { ok: false, error: err?.message || String(err), code: err?.code };
      emit({ type: "tool.result", tool: toolName, ok: false, error: result.error });
      return result;
    }
  }

  /**
   * Execute a single user turn (possibly spanning multiple LLM -> Tool -> LLM steps).
   */
  async runTurn(sandboxId, prompt, options = {}) {
    // Ensure sandbox exists and is running
    this.manager.get(sandboxId);

    const events = [];
    const emit = (ev) => {
      const stamped = { timestamp: new Date().toISOString(), sandboxId, ...ev };
      events.push(stamped);
      if (typeof options.onEvent === "function") {
        options.onEvent(stamped);
      }
    };

    const history = this._histories.get(sandboxId) || [
      {
        role: "system",
        content:
          options.systemPrompt ||
          "You are an AI coding agent running inside an isolated unkernel WebAssembly Linux sandbox.",
      },
    ];

    history.push({ role: "user", content: prompt });
    this._histories.set(sandboxId, history);

    emit({ type: "turn.start", prompt });

    const maxSteps = options.maxSteps ?? this.maxSteps;
    let finalAnswer = "";
    let steps = 0;

    while (steps < maxSteps) {
      steps++;
      const llmReply = await this.llmProxy.chat(sandboxId, {
        model: options.model,
        messages: history,
        tools: DEFAULT_TOOL_SCHEMAS,
        maxTokens: options.maxTokens,
      });

      const toolCalls = llmReply.toolCalls || [];
      emit({
        type: "llm.response",
        step: steps,
        hasToolCalls: toolCalls.length > 0,
        usage: llmReply.usage,
      });

      history.push({
        role: "assistant",
        content: llmReply.content || "",
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });

      if (toolCalls.length === 0) {
        finalAnswer = llmReply.content || "";
        break;
      }

      for (const tc of toolCalls) {
        const toolName = tc.function?.name || tc.name;
        const rawArgs = tc.function?.arguments ?? tc.arguments ?? {};
        const parsedArgs = typeof rawArgs === "string" ? JSON.parse(rawArgs || "{}") : rawArgs;
        const toolResult = await this._dispatchTool(sandboxId, toolName, parsedArgs, emit);

        history.push({
          role: "tool",
          tool_call_id: tc.id || `call_${steps}_${toolName}`,
          name: toolName,
          content: JSON.stringify(toolResult),
        });
      }
    }

    const usage = this.llmProxy.getUsage(sandboxId);
    emit({ type: "turn.complete", steps, usage });

    return {
      sandboxId,
      answer: finalAnswer,
      steps,
      usage,
      events,
    };
  }
}

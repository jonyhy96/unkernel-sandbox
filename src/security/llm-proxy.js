import { PolicyDeniedError, QuotaExceededError } from "../core/errors.js";

/**
 * Host-side Zero-Credential LLM Gateway Proxy.
 * Injects real upstream LLM API keys on the host, enforces model allowlists
 * and per-session token budgets, and records structured usage traces.
 */
export class LlmProxy {
  /**
   * @param {object} [options]
   * @param {string} [options.baseUrl] - OpenAI-compatible endpoint (e.g. https://api.openai.com/v1)
   * @param {string} [options.apiKey] - Upstream API key (stays strictly on host)
   * @param {string[]} [options.allowedModels] - Optional model allowlist
   * @param {number} [options.maxTokensPerSession]
   * @param {Function} [options.handler] - Optional custom/mock completion handler
   * @param {Function} [options.fetchImpl]
   */
  constructor(options = {}) {
    this.baseUrl = (options.baseUrl || process.env.LLM_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
    this.apiKey = options.apiKey || process.env.LLM_API_KEY || "";
    this.allowedModels = options.allowedModels || null;
    this.maxTokensPerSession = options.maxTokensPerSession ?? 200_000;
    this._handler = options.handler || null;
    this._fetch = options.fetchImpl || globalThis.fetch;
    /** @type {Map<string, { promptTokens: number, completionTokens: number, totalTokens: number, calls: number }>} */
    this._usage = new Map();
  }

  getUsage(sessionId) {
    return (
      this._usage.get(sessionId) || {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        calls: 0,
      }
    );
  }

  /**
   * Execute a chat completion on behalf of a sandboxed Agent session.
   */
  async chat(sessionId, request) {
    const model = request.model || "gpt-4o-mini";
    if (this.allowedModels && !this.allowedModels.includes(model)) {
      throw new PolicyDeniedError(`Model '${model}' is not in allowedModels`, {
        model,
        allowedModels: this.allowedModels,
      });
    }

    const usage = this.getUsage(sessionId);
    if (usage.totalTokens >= this.maxTokensPerSession) {
      throw new QuotaExceededError(
        `Session '${sessionId}' exceeded token budget (${this.maxTokensPerSession})`,
        { sessionId, ...usage }
      );
    }

    let result;
    if (this._handler) {
      result = await this._handler({ sessionId, model, ...request });
    } else {
      if (!this.apiKey) {
        throw new PolicyDeniedError(
          "Host LLM_API_KEY is not configured. Configure LLM_API_KEY on the host broker or supply a custom handler."
        );
      }
      const res = await this._fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: request.messages || [],
          ...(request.tools ? { tools: request.tools } : {}),
          ...(request.maxTokens ? { max_tokens: request.maxTokens } : {}),
        }),
      });

      if (!res.ok) {
        const errBody = await res.text();
        throw new Error(`Upstream LLM error (${res.status}): ${errBody}`);
      }
      const data = await res.json();
      const choice = data.choices?.[0]?.message || {};
      result = {
        content: choice.content || "",
        toolCalls: choice.tool_calls || [],
        usage: {
          promptTokens: data.usage?.prompt_tokens ?? 0,
          completionTokens: data.usage?.completion_tokens ?? 0,
          totalTokens: data.usage?.total_tokens ?? 0,
        },
      };
    }

    const promptTokens = result.usage?.promptTokens ?? 0;
    const completionTokens = result.usage?.completionTokens ?? 0;
    const totalTokens = result.usage?.totalTokens ?? promptTokens + completionTokens;

    this._usage.set(sessionId, {
      promptTokens: usage.promptTokens + promptTokens,
      completionTokens: usage.completionTokens + completionTokens,
      totalTokens: usage.totalTokens + totalTokens,
      calls: usage.calls + 1,
    });

    return result;
  }
}

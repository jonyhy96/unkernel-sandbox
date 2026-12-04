export class SandboxError extends Error {
  /**
   * @param {string} message
   * @param {string} [code]
   * @param {number} [statusCode]
   * @param {Record<string, unknown>} [details]
   */
  constructor(message, code = "SANDBOX_ERROR", statusCode = 500, details = undefined) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

export class SandboxNotFoundError extends SandboxError {
  constructor(sandboxId) {
    super(`Sandbox '${sandboxId}' not found`, "SANDBOX_NOT_FOUND", 404, { sandboxId });
  }
}

export class SandboxStateError extends SandboxError {
  constructor(sandboxId, currentState, expectedStates) {
    super(
      `Sandbox '${sandboxId}' is in state '${currentState}', expected: ${expectedStates.join(", ")}`,
      "INVALID_SANDBOX_STATE",
      409,
      { sandboxId, currentState, expectedStates }
    );
  }
}

export class PolicyDeniedError extends SandboxError {
  constructor(message, details = undefined) {
    super(message, "POLICY_DENIED", 403, details);
  }
}

export class QuotaExceededError extends SandboxError {
  constructor(message, details = undefined) {
    super(message, "QUOTA_EXCEEDED", 429, details);
  }
}

export class ExecutionTimeoutError extends SandboxError {
  constructor(timeoutMs, command = undefined) {
    super(
      `Execution timed out after ${timeoutMs}ms`,
      "EXECUTION_TIMEOUT",
      408,
      { timeoutMs, ...(command ? { command } : {}) }
    );
  }
}

export class BackendUnavailableError extends SandboxError {
  constructor(message, details = undefined) {
    super(message, "BACKEND_UNAVAILABLE", 503, details);
  }
}

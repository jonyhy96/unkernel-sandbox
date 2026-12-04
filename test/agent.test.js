import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AgentRuntime,
  EgressBroker,
  LlmProxy,
  MockBackend,
  SandboxManager,
} from "../src/index.js";

describe("Agent: Multi-step reasoning loop + HITL approval", () => {
  it("executes LLM -> write_file -> shell_exec -> final answer with zero guest credentials", async () => {
    const manager = new SandboxManager({ backend: new MockBackend() });
    try {
      let stepCount = 0;
      const llmProxy = new LlmProxy({
        handler: async ({ messages }) => {
          stepCount++;
          if (stepCount === 1) {
            return {
              content: "",
              toolCalls: [
                {
                  id: "call_1",
                  function: {
                    name: "write_file",
                    arguments: JSON.stringify({ path: "/workspace/greeting.txt", content: "hi agent\n" }),
                  },
                },
              ],
              usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
            };
          }
          if (stepCount === 2) {
            return {
              content: "",
              toolCalls: [
                {
                  id: "call_2",
                  function: {
                    name: "shell_exec",
                    arguments: JSON.stringify({ command: "cat /workspace/greeting.txt" }),
                  },
                },
              ],
              usage: { promptTokens: 30, completionTokens: 10, totalTokens: 40 },
            };
          }
          const lastTool = JSON.parse(messages[messages.length - 1].content);
          return {
            content: `Verified file output: ${lastTool.data.stdout.trim()}`,
            toolCalls: [],
            usage: { promptTokens: 35, completionTokens: 12, totalTokens: 47 },
          };
        },
      });

      const approvals = [];
      const agent = new AgentRuntime({
        manager,
        llmProxy,
        egressBroker: new EgressBroker({ allowlist: [] }),
        approvalRequiredTools: ["shell_exec"],
        requestApproval: async ({ tool, args }) => {
          approvals.push({ tool, args });
          return true;
        },
      });

      const sbx = await manager.create({ image: "alpine" });
      const turn = await agent.runTurn(sbx.id, "Create greeting.txt and verify it");

      assert.equal(turn.steps, 3);
      assert.equal(turn.answer, "Verified file output: hi agent");
      assert.equal(turn.usage.totalTokens, 117);
      assert.equal(approvals.length, 1);
      assert.equal(approvals[0].tool, "shell_exec");
    } finally {
      await manager.close();
    }
  });
});

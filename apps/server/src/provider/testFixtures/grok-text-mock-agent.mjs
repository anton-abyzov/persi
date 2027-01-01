// Native Grok's v1 model-selection wire contract, kept independent of the v2 mock.
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

let sessionId = `grok-text-session-${process.pid}`;
let currentModelId = "grok-mock-default";
let currentEffort = "high";
const efforts = {
  "grok-mock-default": ["low", "medium", "high"],
  "grok-mock-alt": [],
  "grok-4.6": ["low", "medium", "high", "xhigh"],
  "grok-5-beta": ["low", "medium", "high", "max"],
};
const models = Object.keys(efforts);
const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const configOptions = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: currentModelId,
    options: models.map((value) => ({ value, name: value })),
  },
  ...(efforts[currentModelId].length === 0
    ? []
    : [
        {
          id: "reasoning_effort",
          name: "Reasoning Effort",
          category: "thought_level",
          type: "select",
          currentValue: currentEffort,
          options: efforts[currentModelId].map((value) => ({ value, name: value })),
        },
      ]),
];
let pendingPromptId;
const finishPrompt = (id) => {
  write({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: process.env.STUDIO_ACP_PROMPT_RESPONSE_TEXT ?? "" },
      },
    },
  });
  write({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
};

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (process.env.STUDIO_ACP_REQUEST_LOG_PATH) {
    NodeFS.appendFileSync(process.env.STUDIO_ACP_REQUEST_LOG_PATH, `${line}\n`);
  }
  if (request.id === undefined) continue;
  if (request.method === undefined) {
    // The client's answer to the permission request sent during a prompt.
    if (request.id === "permission-1" && pendingPromptId !== undefined) {
      finishPrompt(pendingPromptId);
      pendingPromptId = undefined;
    }
    continue;
  }
  let result;
  switch (request.method) {
    case "initialize":
      result = {
        protocolVersion: 1,
        agentInfo: { name: "grok", version: "mock" },
        agentCapabilities: { loadSession: true },
      };
      break;
    case "session/load":
      sessionId = request.params.sessionId;
      // Falls through: a loaded session answers like a new one.
    case "session/new":
      result = {
        sessionId,
        models: {
          currentModelId,
          availableModels: models.map((modelId) => ({ modelId, name: modelId })),
        },
        configOptions: configOptions(),
      };
      break;
    case "session/set_model": {
      if (!models.includes(request.params.modelId)) {
        write({
          jsonrpc: "2.0",
          id: request.id,
          error: { code: -32602, message: "Unknown Grok model" },
        });
        continue;
      }
      const effort = request.params._meta?.reasoningEffort;
      if (effort !== undefined && !efforts[request.params.modelId].includes(effort)) {
        write({
          jsonrpc: "2.0",
          id: request.id,
          error: {
            code: -32602,
            message: "Invalid params",
            data: `model '${request.params.modelId}' has no ${effort} effort`,
          },
        });
        continue;
      }
      currentModelId = request.params.modelId;
      if (effort !== undefined) currentEffort = effort;
      else if (!efforts[currentModelId].includes(currentEffort)) currentEffort = "high";
      // Grok answers first and lists the new model's options in a later update.
      write({ jsonrpc: "2.0", id: request.id, result: {} });
      if (process.env.STUDIO_ACP_HOLD_CONFIG_UPDATES === "1") continue;
      write({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "config_option_update", configOptions: configOptions() },
        },
      });
      continue;
    }
    case "session/prompt":
      if (process.env.STUDIO_ACP_REQUEST_PERMISSION_DURING_PROMPT === "1") {
        pendingPromptId = request.id;
        write({
          jsonrpc: "2.0",
          id: "permission-1",
          method: "session/request_permission",
          params: {
            sessionId,
            toolCall: { toolCallId: "tool-1", title: "Run a command", kind: "execute" },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "reject", name: "Reject", kind: "reject_once" },
            ],
          },
        });
        continue;
      }
      finishPrompt(request.id);
      continue;
    default:
      write({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32601, message: "Method not found" },
      });
      continue;
  }
  write({ jsonrpc: "2.0", id: request.id, result });
}

// Offline ACP agent for the typing benchmark's submit timing (typingSubmit.mjs). A copy
// of scripts/desktop-e2e/fake-acp-agent.mjs with one addition: a prompt that contains
// the word given by --hold (or $PERSI_BENCH_ACP_HOLD) keeps its turn running until the
// app cancels it or stdin closes, so the composer sees a thread with a running turn.
// Every other prompt is answered at once with one short message. It never contacts a
// model or network service and only uses Node built-ins.
import * as NodeReadline from "node:readline";

const holdFlag = process.argv.indexOf("--hold");
const HOLD = (holdFlag >= 0 ? process.argv[holdFlag + 1] : process.env.PERSI_BENCH_ACP_HOLD) ?? "";
const MODEL_ID = "bench-stub-1";
const send = (frame) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
const models = {
  availableModels: [{ modelId: MODEL_ID, name: "Bench stub 1" }],
  currentModelId: MODEL_ID,
};
let sessionCount = 0;
// Held prompts by session: the request id to answer when the turn ends.
const held = new Map();
const say = (sessionId, text) =>
  send({
    method: "session/update",
    params: {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    },
  });

NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.method === undefined) return;
  const { id, method, params = {} } = message;
  if (method === "initialize") {
    return send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: false,
          promptCapabilities: {},
          mcpCapabilities: { http: false, sse: false },
        },
        authMethods: [{ id: "bench-sign-in", name: "Bench sign-in", description: null }],
        agentInfo: { name: "persi-bench-stub", version: "0.0.0-bench" },
      },
    });
  }
  if (method === "authenticate") return send({ id, result: {} });
  if (method === "session/new") {
    sessionCount += 1;
    return send({
      id,
      result: { sessionId: `bench-session-${process.pid}-${sessionCount}`, models },
    });
  }
  if (
    method === "session/set_model" ||
    method === "session/set_mode" ||
    method === "session/set_config_option"
  ) {
    return send({ id, result: {} });
  }
  if (method === "session/prompt") {
    const text = (params.prompt ?? []).map((part) => part.text ?? "").join(" ");
    if (HOLD && text.includes(HOLD)) {
      say(params.sessionId, "Working on it.");
      held.set(params.sessionId, id);
      return;
    }
    say(params.sessionId, "Bench stub reply.");
    return send({ id, result: { stopReason: "end_turn" } });
  }
  if (method === "session/cancel") {
    const heldId = held.get(params.sessionId);
    if (heldId !== undefined) {
      held.delete(params.sessionId);
      send({ id: heldId, result: { stopReason: "cancelled" } });
    }
    return;
  }
  if (id !== undefined)
    send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
});

process.stdin.on("end", () => process.exit(0));

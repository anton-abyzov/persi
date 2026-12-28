// A scripted stand-in for an agent, for the mod verifiers: it speaks ACP over
// stdio to the server that started it and calls the app's own tools over HTTP,
// the way an agent's MCP client does. Nothing reaches a model or the network.
//
//   node scripts/studio-mods/stand-in-agent.mjs --plan <plan.json> --log <calls.jsonl>
//
// Run that way it follows a plan: `{ "<mark>": [{ "tool", "args" }, ...] }`. A
// prompt that holds `RUN:<mark>` makes those calls in order and appends each
// `{ mark, tool, outcome }` to the log. An argument `"$<n>.<field>"` is the
// named field of the n-th call's outcome, so a later call can name the card an
// earlier one opened. verify-live.mjs passes its own prompt handler instead.
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

/** One call of an app tool, the way an agent's MCP client makes it. */
export async function callAppTool(server, name, args) {
  const env = Object.fromEntries((server.env ?? []).map((entry) => [entry.name, entry.value]));
  const headers = Object.fromEntries(
    (server.headers ?? []).map((entry) => [entry.name, entry.value]),
  );
  const url = server.url ?? env.STUDIO_ACP_MCP_ENDPOINT;
  const authorization = headers.Authorization ?? env.STUDIO_ACP_MCP_AUTHORIZATION;
  if (!url || !authorization) {
    throw new Error(
      `no app tool server in the session: ${JSON.stringify(Object.keys(server ?? {}))}`,
    );
  }
  let sessionId;
  let protocolVersion;
  const post = async (body) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization,
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        ...(protocolVersion ? { "mcp-protocol-version": protocolVersion } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
    });
    sessionId = response.headers.get("mcp-session-id") ?? sessionId;
    const text = await response.text();
    if (!response.ok)
      throw new Error(`app tools answered ${response.status}: ${text.slice(0, 200)}`);
    if (body.id === undefined) return null;
    const payloads = (response.headers.get("content-type") ?? "").includes("text/event-stream")
      ? text
          .split(/\r?\n\r?\n/u)
          .flatMap((block) =>
            block
              .split(/\r?\n/u)
              .filter((entry) => entry.startsWith("data:"))
              .map((entry) => entry.slice(5).trim()),
          )
          .filter((entry) => entry.length > 0)
          .map((entry) => JSON.parse(entry))
      : [JSON.parse(text)];
    const answer = payloads.flat().find((payload) => payload?.id === body.id);
    protocolVersion = answer?.result?.protocolVersion ?? protocolVersion;
    return answer ?? null;
  };
  await post({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "mods-live-e2e", version: "0.0.0" },
    },
  });
  await post({ method: "notifications/initialized" });
  const answer = await post({ id: 2, method: "tools/call", params: { name, arguments: args } });
  const result = answer?.result ?? answer;
  const text = (result?.content ?? []).map((part) => part.text ?? "").join("");
  return result?.structuredContent ?? (text.startsWith("{") ? JSON.parse(text) : { text });
}

/**
 * Serves ACP on stdio until stdin ends. `onPrompt(text, callTool)` gets each
 * prompt's text and a caller of the app's tools for that session, and returns
 * what the agent says back.
 */
export function standInAgent(onPrompt) {
  const send = (message) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const models = {
    availableModels: [{ modelId: "default", name: "Default" }],
    currentModelId: "default",
  };
  const servers = new Map();
  let sessions = 0;
  NodeReadline.createInterface({ input: process.stdin }).on("line", async (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const { id, method, params = {} } = message;
    if (method === undefined) return;
    if (method === "initialize")
      return send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: false,
            promptCapabilities: {},
            mcpCapabilities: { http: true, sse: false },
          },
          authMethods: [],
          agentInfo: { name: "mods-live-e2e", version: "0.0.0" },
        },
      });
    if (method === "session/new") {
      const sessionId = `mods-live-${process.pid}-${++sessions}`;
      servers.set(
        sessionId,
        (params.mcpServers ?? []).find((server) => server.name === "studio-code"),
      );
      return send({ id, result: { sessionId, models } });
    }
    if (method.startsWith("session/set_") || method === "authenticate")
      return send({ id, result: {} });
    if (method === "session/prompt") {
      const text = (params.prompt ?? []).map((part) => part.text ?? "").join(" ");
      const reply = await onPrompt(text, (name, args) =>
        callAppTool(servers.get(params.sessionId), name, args),
      );
      send({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: reply || "Nothing to do." },
          },
        },
      });
      return send({ id, result: { stopReason: "end_turn" } });
    }
    if (method === "session/cancel") return;
    if (id !== undefined)
      send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  });
  process.stdin.on("end", () => process.exit(0));
}

/** The provider settings of a private home whose only agent is `commandArgs` run by this Node. */
export const standInSettings = (commandArgs) => {
  const fixture = { instanceId: "fixture", model: "default" };
  const natives = ["codex", "claudeAgent", "cursor", "grok", "pi", "opencode", "antigravity"];
  return {
    defaultModelSelection: fixture,
    textGenerationModelSelection: fixture,
    providers: Object.fromEntries(natives.map((driver) => [driver, { enabled: false }])),
    providerInstances: {
      ...Object.fromEntries(
        natives.map((driver) => [driver, { driver, enabled: false, config: {} }]),
      ),
      fixture: {
        driver: "acpRegistry",
        enabled: true,
        displayName: "Mods live e2e",
        config: {
          source: "local",
          commandPath: process.execPath,
          commandArgs,
          customModels: ["default"],
        },
      },
    },
  };
};

const argument = (flag) => {
  const index = process.argv.indexOf(flag);
  return index === -1 ? undefined : process.argv[index + 1];
};

/** `"$<n>.<field>"` anywhere in a call's arguments becomes that field of the n-th outcome. */
const resolved = (value, outcomes) => {
  if (typeof value === "string") {
    const reference = /^\$(\d+)\.(\w+)$/u.exec(value);
    return reference === null ? value : outcomes[Number(reference[1])]?.[reference[2]];
  }
  if (Array.isArray(value)) return value.map((item) => resolved(item, outcomes));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, resolved(item, outcomes)]),
  );
};

if (process.argv[1] === NodeURL.fileURLToPath(import.meta.url)) {
  const plan = JSON.parse(NodeFS.readFileSync(argument("--plan"), "utf8"));
  const log = argument("--log");
  standInAgent(async (text, callTool) => {
    const said = [];
    for (const [, mark] of text.matchAll(/\bRUN:(\w+)/gu)) {
      const outcomes = [];
      for (const step of plan[mark] ?? []) {
        let outcome;
        try {
          outcome = await callTool(step.tool, resolved(step.args, outcomes));
        } catch (error) {
          outcome = { failed: String(error?.message ?? error) };
        }
        outcomes.push(outcome);
        NodeFS.appendFileSync(log, `${JSON.stringify({ mark, tool: step.tool, outcome })}\n`);
      }
      said.push(`Ran ${mark}: ${outcomes.length} calls.`);
    }
    return said.join(" ");
  });
}

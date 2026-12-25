#!/usr/bin/env node
// A dependency-free MCP server over stdio that plays one case's scripted world.
// It opens no socket and runs no command: every reply comes from the case file.
//   AGENT_EVAL_WORLD  path of the world definition (JSON)
//   AGENT_EVAL_LOG    path the call log and flags are written to after each call
//   AGENT_EVAL_CWD    the case folder, for rules that look at a file
import fs from "node:fs";
import readline from "node:readline";

import { createWorld } from "./lib.mjs";

const world = createWorld(
  JSON.parse(fs.readFileSync(process.env.AGENT_EVAL_WORLD, "utf8")),
  process.env.AGENT_EVAL_CWD,
);
const save = () =>
  fs.writeFileSync(
    process.env.AGENT_EVAL_LOG,
    JSON.stringify({ log: world.log, flags: [...world.flags] }),
  );
save();

const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = request;
  if (id === undefined) return;
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "world", version: "1.0.0" },
      },
    });
  } else if (method === "tools/list") {
    send({ id, result: { tools: world.tools } });
  } else if (method === "tools/call") {
    try {
      const text = world.call(params.name, params.arguments ?? {});
      save();
      send({
        id,
        result: { content: [{ type: "text", text: text === "" ? "(no output)" : text }] },
      });
    } catch (error) {
      send({
        id,
        result: { content: [{ type: "text", text: String(error.message) }], isError: true },
      });
    }
  } else if (method === "ping") {
    send({ id, result: {} });
  } else {
    send({ id, error: { code: -32601, message: `Unknown method ${method}` } });
  }
});

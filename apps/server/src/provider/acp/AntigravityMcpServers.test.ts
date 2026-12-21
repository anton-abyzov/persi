import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { probeRemoteMcpServer, reachableAntigravityMcpServers } from "./AntigravityMcpServers.ts";

const serve = (handler: (request: IncomingMessage, response: ServerResponse) => void) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ readonly url: string; readonly close: () => void }>((resolve) => {
          const server = createServer(handler);
          server.listen(0, "127.0.0.1", () => {
            const { port } = server.address() as AddressInfo;
            resolve({ url: `http://127.0.0.1:${port}`, close: () => server.close() });
          });
        }),
    ),
    (server) => Effect.sync(server.close),
  );

it.effect("leaves out remote MCP servers that refuse initialize and keeps the rest", () =>
  Effect.gen(function* () {
    const methods: string[] = [];
    const { url } = yield* serve((request, response) => {
      let body = "";
      request.on("data", (chunk: Buffer) => (body += chunk.toString()));
      request.on("end", () => {
        methods.push(`${request.method} ${request.url} ${request.headers["x-key"] ?? ""}`);
        if (request.url === "/needs-sign-in") {
          response.writeHead(401).end();
          return;
        }
        if (request.method === "POST")
          assert.equal((JSON.parse(body) as { method: string }).method, "initialize");
        response.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
    });
    const servers = yield* reachableAntigravityMcpServers([
      { type: "http", name: "open", url: `${url}/mcp`, headers: [{ name: "X-Key", value: "k" }] },
      { type: "http", name: "signin", url: `${url}/needs-sign-in`, headers: [] },
      { type: "http", name: "offline", url: "http://127.0.0.1:9/mcp", headers: [] },
      { name: "local", command: "fixture", args: [], env: [] },
    ]);
    assert.deepEqual(
      servers.map((server) => server.name),
      ["open", "local"],
    );
    assert.include(methods, "POST /mcp k");
    // A second check within the cache window sends nothing.
    const before = methods.length;
    assert.isFalse(
      yield* probeRemoteMcpServer({ name: "x", url: `${url}/needs-sign-in`, headers: [] }),
    );
    assert.equal(methods.length, before);
  }).pipe(Effect.scoped),
);

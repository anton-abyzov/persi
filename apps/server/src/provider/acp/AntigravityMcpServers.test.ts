import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { checkRemoteMcpServer, reachableAntigravityMcpServers } from "./AntigravityMcpServers.ts";

it.effect("leaves out remote MCP servers that refuse initialize and keeps the rest", () =>
  Effect.gen(function* () {
    const requests: string[] = [];
    const client = HttpClient.make((request) => {
      requests.push(`${request.method} ${request.url} ${request.headers["x-key"] ?? ""}`);
      if (request.url.endsWith("/offline")) return Effect.die("connection refused");
      const status = request.url.endsWith("/needs-sign-in") ? 401 : 200;
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response("{}", {
            status,
            headers:
              status === 200 && request.method === "POST" ? { "mcp-session-id": "probe" } : {},
          }),
        ),
      );
    });
    const probe = (server: Parameters<typeof checkRemoteMcpServer>[0]) =>
      checkRemoteMcpServer(server).pipe(Effect.provideService(HttpClient.HttpClient, client));
    const servers = yield* reachableAntigravityMcpServers(
      [
        {
          type: "http",
          name: "open",
          url: "https://mcp.test/open",
          headers: [{ name: "X-Key", value: "k" }],
        },
        { type: "http", name: "signin", url: "https://mcp.test/needs-sign-in", headers: [] },
        { type: "http", name: "offline", url: "https://mcp.test/offline", headers: [] },
        { name: "local", command: "fixture", args: [], env: [] },
      ],
      probe,
    );
    assert.deepEqual(
      servers.map((server) => server.name),
      ["open", "local"],
    );
    // The probe sends the entry's headers and closes the session it opened.
    assert.includeMembers(requests, [
      "POST https://mcp.test/open k",
      "DELETE https://mcp.test/open k",
    ]);
    // A second check within the cache window sends nothing.
    const before = requests.length;
    assert.isFalse(
      yield* probe({ name: "signin", url: "https://mcp.test/needs-sign-in", headers: [] }),
    );
    assert.equal(requests.length, before);
  }),
);

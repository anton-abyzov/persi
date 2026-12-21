import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import { checkRemoteMcpServer, reachableAntigravityMcpServers } from "./AntigravityMcpServers.ts";

type Server = Parameters<typeof checkRemoteMcpServer>[0];

const fakeServer = () => {
  const requests: string[] = [];
  const client = HttpClient.make((request) => {
    requests.push(`${request.method} ${request.url} ${request.headers["x-key"] ?? ""}`);
    if (request.url.endsWith("/offline")) return Effect.die("connection refused");
    if (request.url.endsWith("/slow")) return Effect.never;
    const status = request.url.endsWith("/needs-sign-in")
      ? 401
      : request.url.endsWith("/login-redirect")
        ? 302
        : 200;
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response("{}", {
          status,
          headers:
            status === 200 && request.method === "POST"
              ? { "mcp-session-id": "probe" }
              : status === 302
                ? { location: "https://login.test/" }
                : {},
        }),
      ),
    );
  });
  const probe = (server: Server) =>
    checkRemoteMcpServer(server).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provide(NodeCrypto.layer),
    );
  return { requests, probe };
};

it.effect("leaves out remote MCP servers that refuse initialize and keeps the rest", () =>
  Effect.gen(function* () {
    const { requests, probe } = fakeServer();
    const servers = yield* reachableAntigravityMcpServers(
      [
        {
          type: "http",
          name: "open",
          url: "https://a.test/open",
          headers: [{ name: "X-Key", value: "k" }],
        },
        { type: "http", name: "signin", url: "https://a.test/needs-sign-in", headers: [] },
        { type: "http", name: "redirect", url: "https://a.test/login-redirect", headers: [] },
        { type: "http", name: "offline", url: "https://a.test/offline", headers: [] },
        { name: "local", command: "fixture", args: [], env: [] },
      ],
      probe,
    ).pipe(Effect.provide(NodeCrypto.layer));
    assert.deepEqual(
      servers.map((server) => server.name),
      ["open", "local"],
    );
    // The probe sends the entry's headers and closes the session it opened.
    assert.includeMembers(requests, ["POST https://a.test/open k", "DELETE https://a.test/open k"]);
    // A redirect is not followed.
    assert.notInclude(requests.join("\n"), "login.test");
  }),
);

it.effect("gives up after 4 seconds", () =>
  Effect.gen(function* () {
    const { probe } = fakeServer();
    const fiber = yield* Effect.forkChild(
      probe({ name: "slow", url: "https://b.test/slow", headers: [] }),
    );
    yield* TestClock.adjust("5 seconds");
    assert.isFalse(yield* Fiber.join(fiber));
  }),
);

it.effect("reuses a result for 2 minutes, then checks again", () =>
  Effect.gen(function* () {
    const { requests, probe } = fakeServer();
    const server = { name: "signin", url: "https://c.test/needs-sign-in", headers: [] };
    assert.isFalse(yield* probe(server));
    assert.isFalse(yield* probe(server));
    assert.equal(requests.length, 1);
    yield* TestClock.adjust("121 seconds");
    assert.isFalse(yield* probe(server));
    assert.equal(requests.length, 2);
  }),
);

// @effect-diagnostics nodeBuiltinImport:off - the suite seeds real transcript trees on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { HostProcessEnvironment, HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import { UsageDay, type UsageSummary, type UsageSummaryInput } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import { CursorAccess } from "../provider/cursorDesktopToken.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CLAUDE_SESSION_OWNERS_FILE, ownerHash } from "./claudeSessionOwners.ts";
import type { AccountResolution } from "./usageAccountSpans.ts";
import * as UsageService from "./UsageService.ts";

const WINDOW: UsageSummaryInput = {
  timeZone: "UTC",
  sinceDay: UsageDay.make("2026-07-31"),
  untilDay: UsageDay.make("2026-08-02"),
};

const claudeLine = (id: number, outputTokens: number, sessionId = "session-1") =>
  `${JSON.stringify({
    type: "assistant",
    timestamp: "2026-08-01T10:00:00Z",
    requestId: `req_${id}`,
    sessionId,
    message: {
      id: `msg_${id}`,
      model: "claude-fable-5",
      usage: { input_tokens: 10, output_tokens: outputTokens },
    },
  })}\n`;

const outputTokens = (buckets: UsageSummary["buckets"]) =>
  buckets.reduce((sum, bucket) => sum + bucket.totals.outputTokens, 0);

const setup = Effect.gen(function* () {
  const home = yield* Effect.promise(() =>
    NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "usage-service-accounts-")),
  );
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
  );
  const projects = NodePath.join(home, "claude", "projects", "proj");
  yield* Effect.promise(() => NodeFSP.mkdir(projects, { recursive: true }));
  return { home, projects, root: NodePath.join(home, "persi") };
});

const layer = (home: string, baseDir: string) =>
  ServerConfig.layerTest(process.cwd(), baseDir).pipe(
    Layer.provideMerge(NodeServices.layer),
    // Never the real Keychain or Cursor's servers.
    Layer.provideMerge(
      Layer.succeed(CursorAccess, {
        keychainToken: async () => null,
        desktopSignIn: () => null,
        fetch: async () => new Response("unauthorized", { status: 401 }),
      }),
    ),
    Layer.provideMerge(Layer.succeed(HostProcessPlatform, "linux")),
    Layer.provideMerge(
      ServerSettings.layerTest({
        providers: {
          claudeAgent: { homePath: NodePath.join(home, "claude") },
          codex: { homePath: NodePath.join(home, "codex") },
        },
      }),
    ),
    Layer.provideMerge(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({}))),
        ),
      ),
    ),
    Layer.provideMerge(
      Layer.succeed(HostProcessEnvironment, {
        HOME: home,
        GROK_HOME: NodePath.join(home, "grok"),
        OPENCODE_DATA_DIR: NodePath.join(home, "opencode"),
        ANTIGRAVITY_DATA_DIR: NodePath.join(home, "antigravity"),
        XDG_CONFIG_HOME: NodePath.join(home, "config"),
        APPDATA: NodePath.join(home, "config"),
      }),
    ),
  );

/** Every Claude record ran on ann by the spans, and no sign-in was seen at the time. */
const annBySpans: AccountResolution = {
  providers: [],
  signedInKey: () => null,
  forFolder: () => () => ({ accountKey: "claudeAgent:ann@example.com", rule: "history" }),
  forInstance: () => () => ({ accountKey: "claudeAgent:ann@example.com", rule: "history" }),
  knownKeys: new Set(),
  providerAccount: (accountKey) => accountKey.split(":")[1] ?? null,
};

describe("UsageService with several Persi accounts (2005)", () => {
  it.live("leaves out another account's DeepSeek transcript that its hours already count", () =>
    Effect.gen(function* () {
      const { home, projects, root } = yield* setup;
      const owned = NodePath.join(root, "accounts", "usage-owned");
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(NodePath.join(projects, "session-1.jsonl"), claudeLine(1, 5));
        await NodeFSP.writeFile(
          NodePath.join(projects, "session-2.jsonl"),
          claudeLine(2, 7, "session-2"),
        );
        await NodeFSP.mkdir(owned, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(owned, "acct2.json"),
          JSON.stringify({
            version: 1,
            accountId: "acct2",
            sessions: ["session-1", "session-2"],
            recordedSessions: ["session-2"],
            hours: [],
          }),
        );
      });
      const summary = yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        return yield* service.readSummary(WINDOW);
      }).pipe(Effect.provide(layer(home, root)));
      assert.strictEqual(outputTokens(summary.buckets), 0);
      // The Claude session is theirs; the DeepSeek one is in their hours, not a Claude cell.
      assert.deepStrictEqual(
        summary.otherAccounts?.map((other) => [other.accountId, outputTokens(other.buckets)]),
        [["acct2", 5]],
      );
    }).pipe(Effect.scoped),
  );

  it.live("names a Claude session's account by its owner, as Usage > Machines does", () =>
    Effect.gen(function* () {
      const { home, projects, root } = yield* setup;
      const owner = ownerHash("uuid-of-bob");
      const summary = yield* Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(
            NodePath.join(projects, "session-1.jsonl"),
            `${JSON.stringify({ type: "session-owner", accountUuid: "uuid-of-bob", sessionId: "session-1" })}\n${claudeLine(1, 5)}`,
          );
          await NodeFSP.mkdir(config.stateDir, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(config.stateDir, CLAUDE_SESSION_OWNERS_FILE),
            JSON.stringify({
              version: 1,
              files: {},
              owners: { [owner]: ["claudeAgent:bob@example.com", "sessions"] },
            }),
          );
        });
        const service = yield* UsageService.make;
        yield* service.attributeAccounts(Effect.succeed(annBySpans));
        return yield* service.readSummary(WINDOW);
      }).pipe(Effect.provide(layer(home, root)));
      assert.deepStrictEqual(
        summary.buckets.map((bucket) => [bucket.account, bucket.totals.outputTokens]),
        [["bob@example.com", 5]],
      );
    }).pipe(Effect.scoped),
  );
});

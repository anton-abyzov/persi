// @effect-diagnostics nodeBuiltinImport:off - the suite seeds transcripts on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  USAGE_CONTRACT_VERSION,
  UsageDay,
  type ServerProvider,
  type UsageBucket,
} from "@specweave-studio/contracts";
import { HostProcessEnvironment, HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import { mergeUsage } from "@specweave-studio/shared/usageMerge";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import { CursorAccess, type CursorAccessShape } from "../provider/cursorDesktopToken.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageAccountResolution from "./UsageAccountResolution.ts";
import { USAGE_ACCOUNT_SPANS_FILE, encodeSpansFile } from "./usageAccountSpans.ts";
import { UsageLimitHistory } from "./UsageLimitHistory.ts";
import * as UsageService from "./UsageService.ts";

const HOUR = 60 * 60 * 1000;
const ANN_AT = Date.parse("2026-08-01T10:00:00Z");
const LATER_AT = Date.parse("2026-08-01T20:00:00Z");

function claudeLine(id: number, outputTokens: number, at: number, sessionId: string): string {
  return `${JSON.stringify({
    type: "assistant",
    timestamp: DateTime.formatIso(DateTime.makeUnsafe(at)),
    requestId: `req_${id}`,
    sessionId,
    message: {
      id: `msg_${id}`,
      model: "claude-fable-5",
      usage: { input_tokens: 10, output_tokens: outputTokens },
    },
  })}\n`;
}

const outputOf = (buckets: readonly Pick<UsageBucket, "totals">[]) =>
  buckets.reduce((sum, bucket) => sum + bucket.totals.outputTokens, 0);

describe("UsageAccountResolution", () => {
  it.live(
    "splits summary buckets by provider account, and names no login in another account's buckets",
    () =>
      Effect.gen(function* () {
        const home = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "usage-account-resolution-")),
        );
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
        );
        const root = NodePath.join(home, "persi");
        const projects = NodePath.join(home, "claude", "projects", "proj");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(projects, { recursive: true });
          // Own session-1 ran on Ann's account, then on a credential that names nobody.
          await NodeFSP.writeFile(
            NodePath.join(projects, "own.jsonl"),
            claudeLine(1, 5, ANN_AT, "session-1") + claudeLine(2, 7, LATER_AT, "session-1"),
          );
          // Another Persi account on this computer owns session-2.
          await NodeFSP.writeFile(
            NodePath.join(projects, "other.jsonl"),
            claudeLine(3, 11, ANN_AT, "session-2"),
          );
          const owned = NodePath.join(root, "accounts", "usage-owned");
          await NodeFSP.mkdir(owned, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(owned, "acct2.json"),
            JSON.stringify({ version: 1, accountId: "acct2", sessions: ["session-2"], hours: [] }),
          );
        });

        const layer = ServerConfig.layerTest(process.cwd(), root).pipe(
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(
            Layer.succeed(CursorAccess, {
              keychainToken: async () => null,
              desktopSignIn: async () => null,
              fetch: async () => new Response("unauthorized", { status: 401 }),
            } as unknown as CursorAccessShape),
          ),
          Layer.provideMerge(Layer.succeed(HostProcessPlatform, "linux")),
          Layer.provideMerge(
            ServerSettings.layerTest({
              providers: { claudeAgent: { homePath: NodePath.join(home, "claude") } },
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
            }),
          ),
        );

        const { plain, summary } = yield* Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(config.stateDir, { recursive: true });
            await NodeFSP.writeFile(
              NodePath.join(config.stateDir, USAGE_ACCOUNT_SPANS_FILE),
              encodeSpansFile(
                new Map([
                  [
                    "claudeAgent",
                    [
                      {
                        accountKey: "claudeAgent:ann@example.com",
                        from: ANN_AT - HOUR,
                        to: ANN_AT + HOUR,
                      },
                      {
                        accountKey: "claudeAgent:credential:abc",
                        from: LATER_AT - HOUR,
                        to: LATER_AT + HOUR,
                      },
                    ],
                  ],
                ]),
              ),
            );
          });
          const usage = yield* UsageService.make;
          // Before the resolution hands its snapshot in, buckets carry no split.
          const plain = yield* usage.readSummary({
            timeZone: "UTC",
            sinceDay: UsageDay.make("2026-07-31"),
            untilDay: UsageDay.make("2026-08-02"),
          });
          yield* UsageAccountResolution.make.pipe(
            Effect.provideService(UsageService.UsageService, usage),
            Effect.provideService(ProviderRegistry, {
              getProviders: Effect.succeed([] as ReadonlyArray<ServerProvider>),
              streamChanges: Stream.empty,
            } as unknown as ProviderRegistry["Service"]),
            Effect.provideService(UsageLimitHistory, {
              read: () => Effect.succeed({ createdAt: "1970-01-01T00:00:00.000Z", series: [] }),
            } as unknown as UsageLimitHistory["Service"]),
          );
          const summary = yield* usage.readSummary({
            timeZone: "UTC",
            sinceDay: UsageDay.make("2026-07-31"),
            untilDay: UsageDay.make("2026-08-02"),
          });
          return { plain, summary };
        }).pipe(Effect.provide(layer));

        assert.isTrue(plain.buckets.every((bucket) => !bucket.account && !bucket.accounts));

        const [own] = summary.buckets;
        assert.strictEqual(summary.buckets.length, 1);
        assert.deepStrictEqual(
          own!.accounts?.map((part) => [part.account ?? null, part.totals.outputTokens]),
          [
            ["ann@example.com", 5],
            [null, 7],
          ],
        );
        assert.strictEqual(outputOf(own!.accounts ?? []), own!.totals.outputTokens);

        // Another account's use is its own: its buckets name no provider account.
        const others = summary.otherAccounts?.flatMap((other) => other.buckets) ?? [];
        assert.strictEqual(outputOf(others), 11);
        assert.isTrue(others.every((bucket) => !bucket.account && !bucket.accounts));

        const merged = mergeUsage(
          [{ environmentId: EnvironmentId.make("mac"), label: "Mac", summary }],
          USAGE_CONTRACT_VERSION,
        );
        assert.deepStrictEqual(
          merged.providerAccounts?.map((group) => [group.account, group.totalTokens]),
          [
            ["ann@example.com", 15],
            [null, 17],
          ],
        );
        assert.strictEqual(
          merged.providerAccounts?.reduce((sum, group) => sum + group.totalTokens, 0),
          merged.totalTokens,
        );
      }).pipe(Effect.scoped),
  );
});

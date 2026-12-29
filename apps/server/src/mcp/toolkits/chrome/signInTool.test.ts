// @effect-diagnostics globalDate:off -- drives chrome_sign_in_needed with a fake extension and a fake card.
import {
  type AccessRequestSubject,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@specweave-studio/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { describe, expect, it, vi } from "@effect/vitest";

import type { AccessRequestCardResult } from "../../../access/accessRequestCard.ts";
import * as BrowserExtension from "../../../browserExtension/BrowserExtension.ts";
import { connectFake, setup } from "../../../browserExtension/fakeChrome.testkit.ts";
import { newReceivingKey, unseal } from "../../../fleet/fileTransfer/seal.ts";
import { SIGN_IN_SEAL_INFO } from "../../../browserExtension/signInView.ts";
import type * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import { SIGN_IN_SUBJECT_DETAIL, SIGN_IN_WAIT_MS, signInNeeded } from "./signInTool.ts";

const scope = {
  environmentId: EnvironmentId.make("env-m1"),
  capabilities: new Set(["preview"]),
  issuedAt: 0,
  requestNamespace: "thread:t1",
  thread: {
    threadId: ThreadId.make("t1"),
    providerSessionId: "session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
} as McpInvocationContext.McpInvocationScope & { readonly thread: { readonly threadId: string } };

const input = {
  url: "https://app.squareup.com/login",
  reason: "The dues sync needs Square to export today's payments.",
  clientRequestId: "square-daily",
};

function harness(
  answer: (subjects: ReadonlyArray<AccessRequestSubject>) => AccessRequestCardResult["status"],
  paired = true,
  /** Runs once the card is up, before its answer. */
  before: Effect.Effect<unknown, { readonly message: string }> = Effect.void,
) {
  const { extension, token } = setup();
  if (paired) connectFake(extension, token);
  const cards: Array<{ accessTitle: string; subjects: ReadonlyArray<AccessRequestSubject> }> = [];
  const service = {
    requestAccess: (
      _scope: unknown,
      card: { accessTitle: string; subjects: ReadonlyArray<AccessRequestSubject> },
    ) =>
      Effect.sync(() => {
        cards.push(card);
      }).pipe(
        Effect.andThen(before),
        Effect.map(() => ({ status: answer(card.subjects) })),
      ),
  } as unknown as OrchestratorMcpService.OrchestratorMcpService["Service"];
  const layer = Layer.mergeAll(
    Layer.succeed(BrowserExtension.BrowserExtension, extension),
    Layer.succeed(OrchestratorMcpService.OrchestratorMcpService, service),
  );
  const call = () => signInNeeded(scope, input).pipe(Effect.provide(layer));
  return { extension, cards, call };
}

describe("chrome_sign_in_needed (1488)", () => {
  it.effect("shows one sign-in card, and hears Not now as declined", () =>
    Effect.gen(function* () {
      const { cards, call } = harness(() => "denied");
      const result = yield* call();
      expect(result.status).toBe("declined");
      expect(cards).toHaveLength(1);
      expect(cards[0]!.accessTitle).toBe("Sign-in needed on this machine: app.squareup.com");
      expect(cards[0]!.subjects[0]).toMatchObject({
        kind: "sign-in",
        label: "app.squareup.com",
        detail: SIGN_IN_SUBJECT_DETAIL,
      });
      // A retry hears the same answer and raises no second card.
      expect((yield* call()).status).toBe("declined");
      expect(cards).toHaveLength(1);
    }),
  );

  it.effect("after Allow waits for the view, and returns only how it ended", () =>
    Effect.gen(function* () {
      const { extension, cards, call } = harness(() => "allowed");
      const requestId = () => cards[0]!.subjects[0]!.key.slice("sign-in:".length);
      const waiting = yield* Effect.forkChild(call());
      while (cards.length === 0) yield* Effect.yieldNow;
      yield* Effect.promise(async () => {
        const viewer = newReceivingKey();
        const started = await extension.signIn.start(requestId(), viewer.publicKey);
        const { sealed } = await extension.signIn.frame(started.viewId);
        const frame = JSON.parse(unseal(sealed!, viewer, SIGN_IN_SEAL_INFO).toString("utf8"));
        await extension.signIn.end(started.viewId, "done", frame.token);
      });
      const result = yield* Fiber.join(waiting);
      expect(result).toEqual({ status: "done", message: expect.stringContaining("signed in") });
      expect(JSON.stringify(result)).not.toContain("squareup");
    }),
  );

  it.effect("a card that closed unanswered ends the request as expired", () =>
    Effect.gen(function* () {
      const { call } = harness(() => "timed_out");
      expect((yield* call()).status).toBe("expired");
    }),
  );

  it.effect("waits four minutes in all, and a second call keeps waiting on the same card", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
      const press = yield* Deferred.make<AccessRequestCardResult["status"]>();
      const { extension, cards, call } = harness(() => "allowed", true, Deferred.await(press));
      const waitOut = (fiber: Fiber.Fiber<unknown, unknown>, ms: number) =>
        Effect.promise(async () => {
          await vi.advanceTimersByTimeAsync(ms);
          return fiber.pollUnsafe() !== undefined;
        });
      // Nobody touches the card: the call still answers after four minutes, not nine.
      const first = yield* Effect.forkChild(call());
      while (cards.length === 0) yield* Effect.yieldNow;
      expect(yield* waitOut(first, SIGN_IN_WAIT_MS - 1_000)).toBe(false);
      yield* waitOut(first, 2_000);
      expect((yield* Fiber.join(first)).status).toBe("signing_in");
      // The person presses Allow between two calls; the view still opens.
      yield* Deferred.succeed(press, "allowed");
      const requestId = cards[0]!.subjects[0]!.key.slice("sign-in:".length);
      const viewer = newReceivingKey();
      yield* Effect.yieldNow;
      const started = yield* Effect.promise(() =>
        extension.signIn.start(requestId, viewer.publicKey),
      );
      const again = [yield* Effect.forkChild(call()), yield* Effect.forkChild(call())];
      yield* Effect.yieldNow;
      yield* Effect.promise(() => extension.signIn.end(started.viewId, "cancel"));
      for (const fiber of again) expect((yield* Fiber.join(fiber)).status).toBe("cancelled");
      expect(cards).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("a card that could not be shown fails the call, and the next call shows one", () =>
    Effect.gen(function* () {
      let broken = true;
      const { cards, call } = harness(
        () => "denied",
        true,
        Effect.suspend(() => (broken ? Effect.fail({ message: "no live turn" }) : Effect.void)),
      );
      expect(yield* Effect.flip(call())).toMatchObject({ message: "no live turn" });
      broken = false;
      expect((yield* call()).status).toBe("declined");
      expect(cards).toHaveLength(2);
    }),
  );

  it.effect("a call waiting on a card that could not be shown hears so at once", () =>
    Effect.gen(function* () {
      const fail = yield* Deferred.make<void, { readonly message: string }>();
      const { cards, call } = harness(() => "denied", true, Deferred.await(fail));
      const first = yield* Effect.forkChild(Effect.flip(call()));
      while (cards.length === 0) yield* Effect.yieldNow;
      const second = yield* Effect.forkChild(Effect.flip(call()));
      yield* Effect.yieldNow;
      yield* Deferred.fail(fail, { message: "no live turn" });
      expect(yield* Fiber.join(first)).toMatchObject({ message: "no live turn" });
      expect((yield* Fiber.join(second)).message).toMatch(/could not be shown/);
      expect(cards).toHaveLength(1);
    }),
  );

  it.effect("needs Chrome paired on this machine", () =>
    Effect.gen(function* () {
      const { call } = harness(() => "allowed", false);
      const error = yield* Effect.flip(call());
      expect(error.message).toMatch(/this machine's Chrome/);
    }),
  );
});

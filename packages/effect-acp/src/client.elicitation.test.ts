import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import { it, assert } from "@effect/vitest";

import * as AcpClient from "./client.ts";
import * as AcpSchema from "./_generated/schema.gen.ts";
import * as AcpSchemaV1 from "./_generated/schema-v1.gen.ts";
import {
  encodeJsonl,
  jsonRpcNotification,
  jsonRpcRequest,
  jsonRpcResponse,
} from "./_internal/shared.ts";
import { makeInMemoryStdio } from "./_internal/stdio.ts";

import antigravityInitialize from "../test/fixtures/antigravity-initialize.json" with { type: "json" };

const InitializeRequestV1 = jsonRpcRequest("initialize", AcpSchemaV1.InitializeRequest);
const InitializeResponseV1 = jsonRpcResponse(AcpSchemaV1.InitializeResponse);
const decodeWireResponse = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeWireError = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ code: Schema.Finite }) })),
);

const elicitationForm = {
  sessionId: "session-1",
  mode: "form" as const,
  message: "Continue?",
  requestedSchema: {
    type: "object" as const,
    properties: { choice: { type: "string" as const } },
    required: ["choice"],
  },
};
const elicitationUrl = {
  sessionId: "session-1",
  mode: "url" as const,
  elicitationId: "sign-in",
  url: "https://example.com/sign-in",
  message: "Sign in",
};

/**
 * A client that has initialized, offering `elicitation` (none when undefined),
 * as a session runtime does before any agent request can reach it.
 */
const initializedClient = (elicitation: AcpSchema.ClientCapabilities["elicitation"]) =>
  Effect.gen(function* () {
    const { stdio, input, output } = yield* makeInMemoryStdio();
    const acp = yield* AcpClient.make(stdio);
    const initializeFiber = yield* acp.agent
      .initialize({
        protocolVersion: 1,
        clientInfo: { name: "effect-acp-test", version: "0.0.0" },
        clientCapabilities: elicitation === undefined ? {} : { elicitation },
      })
      .pipe(Effect.forkScoped);
    const initializeRequest = yield* Queue.take(output).pipe(
      Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(InitializeRequestV1))),
    );
    yield* Queue.offer(
      input,
      yield* encodeJsonl(InitializeResponseV1, {
        jsonrpc: "2.0",
        id: initializeRequest.id,
        result: { ...antigravityInitialize, protocolVersion: 1 },
      }),
    );
    yield* Fiber.join(initializeFiber);
    return { acp, input, output };
  });

const uninitializedClient = Effect.gen(function* () {
  const { stdio, input, output } = yield* makeInMemoryStdio();
  return { acp: yield* AcpClient.make(stdio), input, output };
});

/** Sends `params` by `method` and returns the wire answer. */
type Stdio = Effect.Success<ReturnType<typeof makeInMemoryStdio>>;

const send = (
  input: Stdio["input"],
  output: Stdio["output"],
  method: string,
  id: number,
  params: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    yield* Queue.offer(
      input,
      yield* encodeJsonl(jsonRpcRequest(method, Schema.Unknown), {
        jsonrpc: "2.0",
        id,
        headers: [],
        method,
        params,
      }),
    );
    return (yield* decodeWireResponse(yield* Queue.take(output))) as {
      readonly jsonrpc?: string;
      readonly id?: number;
      readonly result?: unknown;
      readonly error?: { readonly code?: number };
    };
  });

const ELICITATION_METHODS = ["elicitation/create", "session/elicitation", "_session/elicitation"];

/**
 * Initializes a client offering `elicitation` (or not at all), sends `params`
 * by `method` and returns the wire answer and how often the handler ran.
 */
const elicit = (
  elicitation: AcpSchema.ClientCapabilities["elicitation"] | "uninitialized",
  params: Record<string, unknown>,
  method = "elicitation/create",
) =>
  Effect.gen(function* () {
    const client =
      elicitation === "uninitialized"
        ? yield* uninitializedClient
        : yield* initializedClient(elicitation);
    let calls = 0;
    yield* client.acp.handleElicitation(() => {
      calls++;
      return Effect.succeed({ action: "cancel" as const });
    });
    const answer = yield* send(client.input, client.output, method, 75, params);
    return { answer, calls };
  });

it.effect("answers elicitation/create with the flat action shape", () =>
  Effect.gen(function* () {
    const { acp, input, output } = yield* initializedClient({ form: {} });
    yield* acp.handleElicitation(() =>
      Effect.succeed({ action: "accept" as const, content: { approved: true } }),
    );
    const answer = yield* send(input, output, "elicitation/create", 70, {
      sessionId: "session-1",
      mode: "form",
      message: "Approve this call?",
      requestedSchema: { type: "object", properties: { approved: { type: "boolean" } } },
    });
    assert.deepEqual(answer.result, { action: "accept", content: { approved: true } });
  }).pipe(Effect.scoped),
);

it.effect.each(["accept", "decline", "cancel"] as const)(
  "returns a flat %s action to the SDK and preserves the legacy response",
  (action) =>
    Effect.gen(function* () {
      for (const method of ["elicitation/create", "session/elicitation"]) {
        const { acp, input, output } = yield* initializedClient({ form: {} });
        const answer = action === "accept" ? { action, content: { choice: "yes" } } : { action };
        const response = { ...answer, _meta: { trace: "fixture" } };
        yield* acp.handleElicitation((request) => {
          assert.deepEqual(request, elicitationForm);
          return Effect.succeed(response);
        });
        assert.deepEqual(yield* send(input, output, method, 71, elicitationForm), {
          jsonrpc: "2.0",
          id: 71,
          result:
            method === "elicitation/create" ? response : { action: answer, _meta: response._meta },
        });
      }
    }).pipe(Effect.scoped),
);

it.effect("dispatches SDK URL elicitation to the same registered handler", () =>
  Effect.gen(function* () {
    const { acp, input, output } = yield* initializedClient({ url: {} });
    yield* acp.handleElicitation((request) => {
      assert.deepEqual(request, elicitationUrl);
      return Effect.succeed({ action: "accept" as const });
    });
    assert.deepEqual(yield* send(input, output, "elicitation/create", 72, elicitationUrl), {
      jsonrpc: "2.0",
      id: 72,
      result: { action: "accept" },
    });
  }).pipe(Effect.scoped),
);

it.effect.each(["elicitation/complete", "session/elicitation/complete"])(
  "delivers %s notifications to the completion handler",
  (method) =>
    Effect.gen(function* () {
      const { stdio, input } = yield* makeInMemoryStdio();
      const acp = yield* AcpClient.make(stdio);
      const received = yield* Deferred.make<AcpSchema.CompleteElicitationNotification>();
      yield* acp.handleElicitationComplete((notification) =>
        Deferred.succeed(received, notification).pipe(Effect.asVoid),
      );
      yield* Queue.offer(
        input,
        yield* encodeJsonl(jsonRpcNotification(method, AcpSchema.CompleteElicitationNotification), {
          jsonrpc: "2.0",
          method,
          params: { elicitationId: "elicitation-1" },
        }),
      );
      assert.deepEqual(yield* Deferred.await(received), { elicitationId: "elicitation-1" });
    }).pipe(Effect.scoped),
);

it.effect("rejects malformed SDK elicitation without calling the question handler", () =>
  Effect.gen(function* () {
    const malformed = yield* elicit({ form: {} }, { ...elicitationForm, message: 123 });
    assert.equal(malformed.answer.error?.code, -32602);
    assert.equal(malformed.calls, 0);
  }).pipe(Effect.scoped),
);

it.effect("returns method-not-found when SDK elicitation has no question handler", () =>
  Effect.gen(function* () {
    const { input, output } = yield* initializedClient({ form: {} });
    const response = yield* Queue.offer(
      input,
      yield* encodeJsonl(jsonRpcRequest("elicitation/create", AcpSchema.CreateElicitationRequest), {
        jsonrpc: "2.0",
        id: 74,
        headers: [],
        method: "elicitation/create",
        params: elicitationForm,
      }),
    ).pipe(Effect.andThen(Queue.take(output)), Effect.flatMap(decodeWireError));
    assert.equal(response.error.code, -32601);
  }).pipe(Effect.scoped),
);

it.effect("refuses an elicitation mode the client did not advertise, by every method", () =>
  Effect.gen(function* () {
    for (const method of ELICITATION_METHODS) {
      const urlToFormOnly = yield* elicit({ form: {} }, elicitationUrl, method);
      assert.equal(urlToFormOnly.answer.error?.code, -32602, method);
      assert.equal(urlToFormOnly.calls, 0, method);

      const formToNone = yield* elicit(undefined, elicitationForm, method);
      assert.equal(formToNone.answer.error?.code, -32602, method);
      assert.equal(formToNone.calls, 0, method);
    }
  }).pipe(Effect.scoped),
);

it.effect("refuses every elicitation before initialize has offered any", () =>
  Effect.gen(function* () {
    for (const method of ELICITATION_METHODS) {
      for (const params of [elicitationForm, elicitationUrl]) {
        const early = yield* elicit("uninitialized", params, method);
        assert.equal(early.answer.error?.code, -32602, method);
        assert.equal(early.calls, 0, method);
      }
    }
  }).pipe(Effect.scoped),
);

it.effect("still answers elicitation modes the client advertised, by every method", () =>
  Effect.gen(function* () {
    for (const method of ELICITATION_METHODS) {
      const form = yield* elicit({ form: {} }, elicitationForm, method);
      assert.equal(form.answer.error, undefined, method);
      assert.equal(form.calls, 1, method);

      const url = yield* elicit({ form: {}, url: {} }, elicitationUrl, method);
      assert.equal(url.answer.error, undefined, method);
      assert.equal(url.calls, 1, method);
    }
  }).pipe(Effect.scoped),
);

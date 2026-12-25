import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import {
  type AntigravitySavedSignIn,
  antigravityLookupFailureReason,
  antigravitySavedSignIn,
  GOOGLE_TOKEN_URL,
  GOOGLE_USERINFO_URL,
  lookUpAntigravityAccountEmail,
  makeAntigravityAccountEmail,
} from "./antigravityAccountEmail.ts";

// Fixture values only: nothing here is a real credential.
const REFRESH = "fixture-refresh-token";
const SECRET = "fixture-client-secret";
const ACCESS = "fixture-access-token";

const saved = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    client_id: "fixture-client.apps.example",
    client_secret: SECRET,
    refresh_token: REFRESH,
    token_uri: GOOGLE_TOKEN_URL,
    scopes: ["openid", "https://www.googleapis.com/auth/userinfo.email"],
    project_id: "fixture-project",
    ...overrides,
  });

describe("antigravitySavedSignIn", () => {
  it("reads a Google sign-in that was granted the email scope", () => {
    const signIn = antigravitySavedSignIn(saved());
    expect(signIn).toMatchObject({ refreshToken: REFRESH, clientSecret: SECRET });
    expect(signIn?.key).toMatch(/^[0-9a-f]{64}$/);
    expect(signIn?.key).not.toContain(REFRESH);
    expect(antigravitySavedSignIn(saved({ scopes: "openid email" }))?.key).toBe(signIn?.key);
  });

  it("names a different sign-in differently", () => {
    expect(antigravitySavedSignIn(saved({ refresh_token: "another" }))?.key).not.toBe(
      antigravitySavedSignIn(saved())?.key,
    );
  });

  it("refuses a token endpoint that is not Google's, a missing scope and a partial sign-in", () => {
    for (const contents of [
      saved({ token_uri: "https://oauth2.googleapis.com.example/token" }),
      saved({ token_uri: "http://oauth2.googleapis.com/token" }),
      saved({ token_uri: undefined }),
      saved({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] }),
      saved({ scopes: undefined }),
      saved({ refresh_token: "" }),
      saved({ client_secret: undefined }),
      "not json",
      "[]",
    ]) {
      expect(antigravitySavedSignIn(contents)).toBeUndefined();
    }
  });
});

describe("antigravityLookupFailureReason", () => {
  it("names a status or an error kind and never quotes a message", () => {
    expect(antigravityLookupFailureReason({ response: { status: 400 } })).toBe("HTTP 400");
    expect(
      antigravityLookupFailureReason({
        _tag: "HttpClientError",
        reason: { _tag: "StatusCodeError", response: { status: 401 } },
        message: `refused ${REFRESH}`,
      }),
    ).toBe("HTTP 401");
    expect(
      antigravityLookupFailureReason({ _tag: "TimeoutError", message: `sent ${SECRET}` }),
    ).toBe("TimeoutError");
    for (const odd of [
      { _tag: `Bearer ${ACCESS}` },
      { _tag: REFRESH, response: { status: REFRESH } },
      new Error(`refused ${REFRESH}`),
      REFRESH,
      null,
    ]) {
      expect(antigravityLookupFailureReason(odd)).toBe("unknown");
    }
  });
});

const signIn = antigravitySavedSignIn(saved()) as AntigravitySavedSignIn;

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
  readonly body: string;
}

const google = (
  answers: {
    readonly token?: { readonly status?: number; readonly body: unknown };
    readonly user?: { readonly status?: number; readonly body: unknown };
  },
  seen: Array<Seen> = [],
) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      seen.push({
        method: request.method,
        url: request.url,
        authorization: request.headers.authorization,
        body: request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
      });
      const answer =
        request.url === GOOGLE_TOKEN_URL
          ? (answers.token ?? { body: { access_token: ACCESS } })
          : (answers.user ?? { body: { email: "person@example.com", email_verified: true } });
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 }),
      );
    }),
  );

const lookUp = (client: HttpClient.HttpClient) =>
  lookUpAntigravityAccountEmail(signIn).pipe(Effect.provideService(HttpClient.HttpClient, client));

describe("lookUpAntigravityAccountEmail", () => {
  it.effect("exchanges the sign-in at Google and keeps only the email", () =>
    Effect.gen(function* () {
      const seen: Array<Seen> = [];
      expect(yield* lookUp(google({}, seen))).toBe("person@example.com");
      expect(seen.map((request) => [request.method, request.url])).toEqual([
        ["POST", GOOGLE_TOKEN_URL],
        ["GET", GOOGLE_USERINFO_URL],
      ]);
      const form = new URLSearchParams(seen[0]?.body);
      expect(form.get("grant_type")).toBe("refresh_token");
      expect(form.get("refresh_token")).toBe(REFRESH);
      // The saved sign-in goes to the token endpoint only.
      expect(seen[1]?.authorization).toBe(`Bearer ${ACCESS}`);
      expect(seen[1]?.body).not.toContain(REFRESH);
    }),
  );

  it.effect("reports nothing when Google refuses, names no email or has not verified it", () =>
    Effect.gen(function* () {
      for (const answers of [
        { token: { status: 400, body: { error: "invalid_grant" } } },
        { token: { body: {} } },
        { user: { status: 401, body: {} } },
        { user: { body: {} } },
        { user: { body: { email: "not an address" } } },
        { user: { body: { email: "person@example.com", email_verified: false } } },
      ]) {
        expect(yield* lookUp(google(answers))).toBeUndefined();
      }
    }),
  );

  it.effect("never lets a failed request carry the sign-in into a result or a log", () =>
    Effect.gen(function* () {
      const logged: Array<string> = [];
      const failing = HttpClient.make((request) =>
        // A transport failure that quotes what it was sent.
        Effect.die(
          new Error(
            `connect failed for ${request.url} with ${REFRESH} ${SECRET} ${JSON.stringify(request.body)}`,
          ),
        ),
      );
      const result = yield* lookUp(failing).pipe(
        Effect.provide(
          Logger.layer(
            [
              Logger.make((entry) => {
                logged.push(JSON.stringify([entry.message, String(entry.cause)]));
              }),
            ],
            { mergeWithExisting: false },
          ),
        ),
      );
      expect(result).toBeUndefined();
      expect(logged.join("\n")).not.toContain(REFRESH);
      expect(logged.join("\n")).not.toContain(SECRET);
    }),
  );

  it.effect("logs a refused lookup as its step and status, and nothing it was sent", () =>
    Effect.gen(function* () {
      const logged: Array<string> = [];
      const refusing = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ error: `invalid_grant for ${REFRESH} ${SECRET}` }), {
              status: 400,
              headers: { "x-echo": `${REFRESH} ${ACCESS}` },
            }),
          ),
        ),
      );
      const result = yield* lookUp(refusing).pipe(
        Effect.provide(
          Logger.layer(
            [
              Logger.make((entry) => {
                logged.push(
                  JSON.stringify([
                    entry.message,
                    String(entry.cause),
                    [...entry.fiber.getRef(References.CurrentLogAnnotations)],
                  ]),
                );
              }),
            ],
            { mergeWithExisting: false },
          ),
        ),
      );
      expect(result).toBeUndefined();
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain("Antigravity account email lookup failed");
      expect(logged[0]).toContain("token");
      expect(logged[0]).toContain("HTTP 400");
      for (const secret of [REFRESH, SECRET, ACCESS, "invalid_grant"]) {
        expect(logged[0]).not.toContain(secret);
      }
    }),
  );
});

const makeFixture = Effect.fn("makeAccountEmailFixture")(function* (
  answer: Effect.Effect<string | undefined> = Effect.succeed("person@example.com"),
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // A private folder made for this test: never a real profile.
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "antigravity-email-test-" });
  const tokenPath = path.join(home, "acp_token.json");
  const cachePath = path.join(home, "persi-account.json");
  const asked: Array<string> = [];
  const make = makeAntigravityAccountEmail({
    tokenPath,
    cachePath,
    lookUp: (asking) =>
      Effect.sync(() => {
        asked.push(asking.key);
      }).pipe(Effect.andThen(answer)),
  });
  const write = (contents: string) => fileSystem.writeFileString(tokenPath, contents);
  return { fileSystem, tokenPath, cachePath, asked, make, write };
});

describe("makeAntigravityAccountEmail", () => {
  it.effect("asks once per sign-in, also across a restart, and stores no credential", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        yield* fixture.write(saved());
        const first = yield* fixture.make;
        expect(yield* first.read).toBe("person@example.com");
        expect(yield* first.read).toBe("person@example.com");
        // A restarted server starts with nothing remembered.
        const restarted = yield* fixture.make;
        expect(yield* restarted.read).toBe("person@example.com");
        expect(fixture.asked).toHaveLength(1);

        const stored = yield* fixture.fileSystem.readFileString(fixture.cachePath);
        expect(stored).not.toContain(REFRESH);
        expect(stored).not.toContain(SECRET);
        expect(JSON.parse(stored)).toEqual({ key: signIn.key, email: "person@example.com" });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("asks again for another sign-in and never reuses the previous account's email", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        yield* fixture.write(saved());
        const email = yield* fixture.make;
        expect(yield* email.read).toBe("person@example.com");
        yield* fixture.write(saved({ refresh_token: "another-fixture-token" }));
        yield* email.read;
        expect(fixture.asked).toHaveLength(2);
        expect(new Set(fixture.asked).size).toBe(2);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("asks nobody without a usable saved sign-in", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        const email = yield* fixture.make;
        expect(yield* email.read).toBeUndefined();
        yield* fixture.write(saved({ token_uri: "https://tokens.example/token" }));
        expect(yield* email.read).toBeUndefined();
        yield* fixture.write(saved({ scopes: [] }));
        expect(yield* email.read).toBeUndefined();
        expect(fixture.asked).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not ask again for hours after Google gave no email", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeFixture(Effect.succeed(undefined));
        yield* fixture.write(saved());
        const email = yield* fixture.make;
        expect(yield* email.read).toBeUndefined();
        yield* TestClock.adjust("5 hours");
        expect(yield* email.read).toBeUndefined();
        expect(fixture.asked).toHaveLength(1);
        expect(yield* fixture.fileSystem.exists(fixture.cachePath)).toBe(false);
        yield* TestClock.adjust("2 hours");
        yield* email.read;
        expect(fixture.asked).toHaveLength(2);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("drops an answer when the sign-in changed while Google was asked", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const asking = yield* Deferred.make<void>();
        const answer = yield* Deferred.make<string | undefined>();
        const fixture = yield* makeFixture(
          Deferred.succeed(asking, undefined).pipe(Effect.andThen(Deferred.await(answer))),
        );
        yield* fixture.write(saved());
        const email = yield* fixture.make;
        const reading = yield* Effect.forkChild(email.read);
        yield* Deferred.await(asking);
        yield* fixture.write(saved({ refresh_token: "another-fixture-token" }));
        yield* Deferred.succeed(answer, "previous@example.com");
        expect(yield* Fiber.join(reading)).toBeUndefined();
        expect(yield* fixture.fileSystem.exists(fixture.cachePath)).toBe(false);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

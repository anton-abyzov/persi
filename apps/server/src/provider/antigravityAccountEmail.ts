// @effect-diagnostics nodeBuiltinImport:off -- Hash the saved sign-in so one lookup serves it.
/**
 * The email of the Google account an Antigravity instance is signed in to.
 *
 * The agent never reports it, and its saved sign-in holds no email. Google
 * does: the saved sign-in is exchanged for a short-lived access token, Google's
 * userinfo endpoint is asked once, and only the email is kept. The answer is
 * stored beside the profile under a one-way hash of the sign-in, so the same
 * sign-in is never asked about twice.
 *
 * Nothing here logs or returns a credential, and no failure carries its cause:
 * a request that failed could quote the token it was sent with. A failed
 * lookup is logged as the step that failed and an HTTP status or error kind,
 * never a message, a body or a header.
 */
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

/** The only token endpoint a saved sign-in may name. Anything else is refused unasked. */
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";

const EMAIL_SCOPES: ReadonlySet<string> = new Set([
  "email",
  "https://www.googleapis.com/auth/userinfo.email",
]);
const MAX_FILE_BYTES = 65_536;
const HTTP_TIMEOUT = "10 seconds";
/** A sign-in Google would not name is asked about again only after this long. */
const RETRY_AFTER_MS = 6 * 60 * 60 * 1_000;
const KEY_SALT = "persi-antigravity-sign-in:v1:";

export interface AntigravitySavedSignIn {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly refreshToken: string;
  /** One-way hash of the sign-in. Safe to store; names the sign-in, not the account. */
  readonly key: string;
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value : undefined;

const scopesOf = (value: unknown): ReadonlyArray<string> =>
  typeof value === "string"
    ? value.split(/\s+/)
    : Array.isArray(value)
      ? value.filter((entry): entry is string => typeof entry === "string")
      : [];

/** Only something shaped like an address names an account. */
const emailOf = (value: unknown): string | undefined => {
  const email = nonEmpty(value)?.trim();
  return email && /^[^\s@]+@[^\s@]+$/.test(email) ? email : undefined;
};

/**
 * The saved Google sign-in, when it can be asked for an email: it must name
 * Google's own token endpoint and have been granted the email scope.
 */
export function antigravitySavedSignIn(contents: string): AntigravitySavedSignIn | undefined {
  const parsed = parseObject(contents);
  if (!parsed) return undefined;
  if (parsed.token_uri !== GOOGLE_TOKEN_URL) return undefined;
  if (!scopesOf(parsed.scopes).some((scope) => EMAIL_SCOPES.has(scope))) return undefined;
  const clientId = nonEmpty(parsed.client_id);
  const clientSecret = nonEmpty(parsed.client_secret);
  const refreshToken = nonEmpty(parsed.refresh_token);
  if (!clientId || !clientSecret || !refreshToken) return undefined;
  const key = NodeCrypto.createHash("sha256")
    .update(`${KEY_SALT}${clientId}\n${refreshToken}`)
    .digest("hex");
  return { clientId, clientSecret, refreshToken, key };
}

/**
 * Why a request failed, as an HTTP status or the error's kind. Messages,
 * bodies and headers are never read: any of them could quote the sign-in.
 */
export function antigravityLookupFailureReason(error: unknown): string {
  const record = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
  const top = record(error);
  const reason = record(top?.reason);
  for (const holder of [reason, top]) {
    const status = record(holder?.response)?.status;
    if (typeof status === "number" && Number.isInteger(status)) return `HTTP ${status}`;
  }
  for (const holder of [reason, top]) {
    const tag = holder?._tag;
    if (typeof tag === "string" && /^[A-Za-z]{1,40}$/.test(tag)) return tag;
  }
  return "unknown";
}

const logLookupFailure = (step: "token" | "userinfo" | "answer", reason: string) =>
  Effect.logWarning("Antigravity account email lookup failed").pipe(
    Effect.annotateLogs({ step, reason }),
  );

const TokenResponse = Schema.Struct({ access_token: Schema.String });
const UserInfoResponse = Schema.Struct({
  email: Schema.optional(Schema.String),
  email_verified: Schema.optional(Schema.Boolean),
});

/**
 * Asks Google which account the sign-in belongs to. Undefined on any failure;
 * the cause is dropped on purpose (see the file comment).
 */
export const lookUpAntigravityAccountEmail = (
  signIn: AntigravitySavedSignIn,
): Effect.Effect<string | undefined, never, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const token = yield* client
      .execute(
        HttpClientRequest.post(GOOGLE_TOKEN_URL).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.bodyUrlParams({
            grant_type: "refresh_token",
            refresh_token: signIn.refreshToken,
            client_id: signIn.clientId,
            client_secret: signIn.clientSecret,
          }),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(TokenResponse)),
        Effect.timeout(HTTP_TIMEOUT),
        Effect.tapError((error) =>
          logLookupFailure("token", antigravityLookupFailureReason(error)),
        ),
      );
    const user = yield* client
      .execute(
        HttpClientRequest.get(GOOGLE_USERINFO_URL).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.bearerToken(token.access_token),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(UserInfoResponse)),
        Effect.timeout(HTTP_TIMEOUT),
        Effect.tapError((error) =>
          logLookupFailure("userinfo", antigravityLookupFailureReason(error)),
        ),
      );
    const email = user.email_verified === false ? undefined : emailOf(user.email);
    if (!email) {
      yield* logLookupFailure(
        "answer",
        user.email_verified === false ? "email not verified" : "no email",
      );
    }
    return email;
  }).pipe(
    // Google answers these directly. A redirect would carry the sign-in elsewhere.
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.catchCause(() => Effect.succeed(undefined)),
  );

const encodeStored = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ key: Schema.String, email: Schema.String })),
);

interface Remembered {
  readonly key: string;
  readonly email: string | undefined;
  readonly at: number;
}

/**
 * Reads the account email for the sign-in saved at `tokenPath`, asking Google
 * at most once per sign-in. `cachePath` keeps the answer across restarts; it
 * holds the email and the sign-in's hash, never a credential.
 */
export const makeAntigravityAccountEmail = Effect.fn("makeAntigravityAccountEmail")(
  function* (input: {
    readonly tokenPath: string;
    readonly cachePath: string;
    readonly lookUp: (signIn: AntigravitySavedSignIn) => Effect.Effect<string | undefined>;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const gate = yield* Semaphore.make(1);
    let remembered: Remembered | undefined;

    const readSmall = (file: string) =>
      Effect.gen(function* () {
        const info = yield* fileSystem.stat(file);
        if (Number(info.size) > MAX_FILE_BYTES) return undefined;
        return yield* fileSystem.readFileString(file);
      }).pipe(Effect.catchCause(() => Effect.succeed(undefined)));

    const savedSignIn = readSmall(input.tokenPath).pipe(
      Effect.map((contents) =>
        contents === undefined ? undefined : antigravitySavedSignIn(contents),
      ),
    );

    const stored = (key: string) =>
      readSmall(input.cachePath).pipe(
        Effect.map((contents) => {
          const parsed = contents === undefined ? undefined : parseObject(contents);
          return parsed?.key === key ? emailOf(parsed.email) : undefined;
        }),
      );

    const read = Effect.gen(function* () {
      const signIn = yield* savedSignIn;
      if (!signIn) return undefined;
      const now = yield* Clock.currentTimeMillis;
      if (remembered?.key === signIn.key) {
        if (remembered.email) return remembered.email;
        if (now - remembered.at < RETRY_AFTER_MS) return undefined;
      }
      const known = yield* stored(signIn.key);
      if (known) {
        remembered = { key: signIn.key, email: known, at: now };
        return known;
      }
      const email = yield* input.lookUp(signIn);
      // A sign-in finished meanwhile may be another account: the answer is the old one's.
      if ((yield* savedSignIn)?.key !== signIn.key) return undefined;
      remembered = { key: signIn.key, email, at: now };
      if (email) {
        yield* fileSystem
          .writeFileString(input.cachePath, `${encodeStored({ key: signIn.key, email })}\n`, {
            mode: 0o600,
          })
          .pipe(Effect.ignoreCause);
      }
      return email;
    });

    return {
      read: gate.withPermits(1)(read),
      /** The saved sign-in's hash, or undefined when there is none to name. */
      signInKey: savedSignIn.pipe(Effect.map((signIn) => signIn?.key)),
    };
  },
);

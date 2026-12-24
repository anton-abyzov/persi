import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

/** Null asks the host to reject this bearer and reconnect through its normal backoff. */
export async function requestDesktopServiceTicket(
  base: URL,
  bearer: string,
  send: (url: URL, options: RequestInit) => Promise<Response>,
): Promise<string | null> {
  const response = await send(new URL("/api/auth/websocket-ticket", base), {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 401) {
    // The ticket endpoint can require a person to reapprove the device. A new
    // bearer cannot resolve that hold. Older services return an empty 401.
    const body: unknown = await response.json().catch(() => null);
    if (body && typeof body === "object" && !bearerRejected(body)) throw new Error("ticket 401");
    return null;
  }
  if (!response.ok) throw new Error(`ticket ${response.status}`);
  const body = (await response.json()) as { readonly ticket?: unknown };
  if (typeof body.ticket !== "string") throw new Error("no ticket");
  return body.ticket;
}

/** The layer owns the timer. It never starts a login on an idle, unattached service. */
export function startBearerRenewal(
  ready: Effect.Effect<void>,
  tick: (now: number) => Effect.Effect<void, unknown>,
) {
  const loop = Effect.sleep("5 minutes").pipe(
    Effect.andThen(Clock.currentTimeMillis),
    Effect.flatMap(tick),
    Effect.ignore,
    Effect.forever,
  );
  return ready.pipe(Effect.andThen(loop), Effect.forkScoped);
}

/** A malformed service response or an approval hold must preserve the credential. */
export function bearerRejected(body: unknown): boolean {
  if (typeof body !== "object" || !body) return false;
  const error = body as Record<string, unknown>;
  return (
    error.code === "auth_invalid" &&
    error.reason === "invalid_credential" &&
    !error.refusal &&
    !error.teamRulesMessage &&
    !error.dpopFailureReason
  );
}

/** One instance per attachment. Access is serialized by the local service mutex. */
const WEEK = 7 * 24 * 60 * 60 * 1000;
const RETRY_MS = 60_000;

export const renewalDue = (expiresAt: number | undefined, now: number) =>
  expiresAt !== undefined && expiresAt - now < WEEK;

export class DesktopServiceBearerRenewal {
  private current?: { token: string; expiresAt: number | undefined; renewAt: number };
  private rejected = false;
  private retryAt = 0;

  /** Ignore a late 401 from a request sent before the last successful renewal. */
  reject(token: string) {
    if (this.current?.token === token) this.rejected = true;
  }

  /** Never let the encrypted copy revive a rejected or expiring in-memory token. */
  replacing(token: string) {
    return this.current?.token === token;
  }

  due(now: number): boolean {
    return !!this.current && now >= this.retryAt && (this.rejected || now >= this.current.renewAt);
  }

  lookup(now: number) {
    const cached = this.current;
    if (!cached) return { kind: "resolve" } as const;
    const valid = !this.rejected && (cached.expiresAt === undefined || now < cached.expiresAt);
    if (valid && now < cached.renewAt) return { kind: "cached", token: cached.token } as const;
    if (now < this.retryAt) {
      return valid
        ? ({ kind: "cached", token: cached.token } as const)
        : ({ kind: "backoff" } as const);
    }
    this.retryAt = now + RETRY_MS;
    return { kind: "resolve" } as const;
  }

  remember(token: string, expiresAt: number | undefined, now: number) {
    // If the first credential is already within the window, refresh on the
    // next tick. A service issuing only short-lived replacements must not
    // trigger a CLI invocation for each request.
    const renewAt =
      expiresAt === undefined
        ? Infinity
        : renewalDue(expiresAt, now)
          ? this.current || expiresAt - now <= RETRY_MS
            ? now + (expiresAt - now) / 2
            : now + RETRY_MS
          : expiresAt - WEEK + 1;
    this.current = { token, expiresAt, renewAt };
    this.rejected = false;
  }
}

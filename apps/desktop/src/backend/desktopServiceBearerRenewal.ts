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
    // A service issuing short-lived tokens must not cause a CLI invocation per request.
    const renewAt =
      expiresAt === undefined
        ? Infinity
        : renewalDue(expiresAt, now)
          ? now + (expiresAt - now) / 2
          : expiresAt - WEEK + 1;
    this.current = { token, expiresAt, renewAt };
    this.rejected = false;
  }
}

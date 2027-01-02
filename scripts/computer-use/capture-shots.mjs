/**
 * One temporary, already-authorized recording session. The caller owns login,
 * verifies the exact scope and wires Stop and scope invalidation to signal.
 * readPending snapshots current work (never waits for a new request). It returns
 * { scope, shots: string[] }. capture must honor the supplied AbortSignal.
 * revoke is bound to this session only and must verify revocation.
 */
export async function captureShots({
  scope,
  authorizedShots,
  expiresAt,
  signal,
  readPending,
  capture,
  revoke,
}) {
  let timer;
  let captureFailure;
  const lifetime = new AbortController();
  try {
    const remaining = expiresAt - Date.now();
    if (!Number.isSafeInteger(expiresAt) || remaining <= 0) {
      throw new Error("Invalid or expired capture deadline");
    }
    const allowed = new Set(shotList(scope, authorizedShots, "authorized"));
    const active = AbortSignal.any([signal, lifetime.signal]);
    const expire = () => lifetime.abort(new Error("Capture deadline reached"));
    // Native timeout delays overflow at about 25 days. A session can expire
    // later, but this loop still revokes as soon as current work is complete.
    const armDeadline = () => {
      const delay = expiresAt - Date.now();
      if (delay <= 0) expire();
      else timer = setTimeout(armDeadline, Math.min(delay, 2 ** 31 - 1));
    };
    armDeadline();
    const check = () => {
      if (Date.now() >= expiresAt) expire();
      active.throwIfAborted();
    };
    // Cleanup cannot depend on a stuck recorder acknowledging cancellation.
    const run = async (action) => {
      check();
      const stopped = Promise.withResolvers();
      const abort = () => stopped.reject(active.reason);
      active.addEventListener("abort", abort, { once: true });
      try {
        return await Promise.race([stopped.promise, (async () => action(active))()]);
      } finally {
        active.removeEventListener("abort", abort);
      }
    };
    const done = new Set();
    while (true) {
      const pending = await run(readPending);
      check();
      if (!pending || typeof pending !== "object" || Array.isArray(pending)) {
        throw new Error("Invalid pending shot list: expected a snapshot with scope and shots");
      }
      const { scope: pendingScope, shots } = pending;
      const ids = shotList(pendingScope, shots, "pending");
      if (pendingScope !== scope || !ids.every((id) => allowed.has(id))) {
        throw new Error("Recording scope changed");
      }
      const next = ids.find((id) => !done.has(id));
      if (next === undefined) return [...done];
      await run((signal) => capture(next, signal));
      done.add(next);
    }
  } catch (error) {
    captureFailure = { error };
    throw error;
  } finally {
    clearTimeout(timer);
    lifetime.abort();
    await revokeSession(revoke, captureFailure);
  }
}

function shotList(scope, shots, source) {
  if (typeof scope !== "string" || !scope.trim()) {
    throw new Error(`Invalid ${source} shot list: expected a nonempty recording scope`);
  }
  // Snapshot once and turn sparse slots into explicit invalid IDs before selection.
  const ids = Array.isArray(shots) ? [...shots] : null;
  if (!ids || ids.some((id) => typeof id !== "string" || !id.trim())) {
    throw new Error(`Invalid ${source} shot list: expected an array of nonempty string IDs`);
  }
  return ids;
}

async function revokeSession(revoke, captureFailure) {
  try {
    await revoke();
  } catch (error) {
    if (!captureFailure) throw error;
    throw new AggregateError(
      [captureFailure.error, error],
      "Recording and revocation both failed",
      {
        cause: error,
      },
    );
  }
}

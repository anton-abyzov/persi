import type { ProviderApprovalDecision } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";

import { openCodeWildcardMatches } from "./OpenCodePermissionEval.ts";

interface Ask {
  readonly permission: string;
  readonly patterns: ReadonlyArray<string>;
}

/**
 * "Always allow this session", kept by the adapter. OpenCode 1.x stores an
 * `always` reply per project for the life of its server
 * (`permission/index.ts` at v1.15.13: `approved` is loaded by project id and
 * checked after the session's rules), so it would outlive the session, reach
 * other threads on the same server and override the deny rules of a session
 * that replaces a lowered one. The adapter answers OpenCode `once` and
 * approves later asks itself, only within the root session the grant was
 * given in and its Task children.
 */
export function makeOpenCodeSessionGrants<E>(
  /** Answers one ask `once`. */
  replyOnce: (requestID: string) => Effect.Effect<unknown, E>,
) {
  const grants = new Map<
    string,
    Array<{ readonly permission: string; readonly pattern: string }>
  >();
  const grant = (
    rootSessionId: string,
    request: { readonly permission: string; readonly always: ReadonlyArray<string> },
  ) => {
    const held = grants.get(rootSessionId) ?? [];
    for (const pattern of request.always) held.push({ permission: request.permission, pattern });
    grants.set(rootSessionId, held);
  };
  /** Whether the root session's grants allow every pattern a request asks for. */
  const covers = (rootSessionId: string, request: Ask): boolean => {
    const held = grants.get(rootSessionId) ?? [];
    return (
      request.patterns.length > 0 &&
      request.patterns.every((pattern) =>
        held.some(
          (entry) =>
            openCodeWildcardMatches(request.permission, entry.permission) &&
            openCodeWildcardMatches(pattern, entry.pattern),
        ),
      )
    );
  };
  /** Answers an ask the grants cover; false when none does or OpenCode did not take it. */
  const answer = (rootSessionId: string, request: Ask, requestID: string) =>
    covers(rootSessionId, request)
      ? replyOnce(requestID).pipe(
          Effect.timeout("10 seconds"),
          Effect.as(true),
          Effect.catchCause(() => Effect.succeed(false)),
        )
      : Effect.succeed(false);
  return {
    grant,
    covers,
    answer,
    /**
     * After a reply: a "for session" decision records its grant and answers
     * the root session's other open asks it covers, as OpenCode's own
     * `always` did.
     */
    afterReply: (
      decision: ProviderApprovalDecision,
      rootSessionId: string,
      request: { readonly permission: string; readonly always: ReadonlyArray<string> } | undefined,
      open: ReadonlyArray<{
        readonly nativeRequestId: string;
        readonly state: { readonly nativeSessionId: string };
        readonly permission?: Ask;
      }>,
    ) => {
      if (request === undefined) return Effect.void;
      if (decision !== "acceptForSession" && decision !== "acceptAlways") return Effect.void;
      grant(rootSessionId, request);
      return Effect.forEach(
        open,
        (other) =>
          other.permission === undefined || other.state.nativeSessionId !== rootSessionId
            ? Effect.void
            : answer(rootSessionId, other.permission, other.nativeRequestId),
        { discard: true },
      );
    },
  };
}

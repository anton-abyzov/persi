/**
 * Whether a thread's options menu can carry the Advisor or Adversarial review
 * row. Kept apart from the rows themselves so the composer can ask without
 * loading the menu, which is lazy for the reason TraitsPicker gives.
 */
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@specweave-studio/client-runtime/state/shell";
import type { ScopedThreadRef } from "@specweave-studio/contracts";
import { isAdversarialReviewThreadTitle } from "@specweave-studio/shared/adversarialReview";
import { Atom } from "effect/reactivity";
import { useContext } from "react";

import { useEnvironment } from "../../state/environments";
import { SelectedThreadShell, resolveSelectedThreadShell } from "../../state/selectedThreadShell";
import { environmentThreadShells } from "../../state/threads";

const NO_THREAD_SHELL_ATOM = Atom.make<EnvironmentThreadShell | null>(null).pipe(
  Atom.withLabel("web-thread-advisor-row:no-shell"),
);
// The rows read only these two fields. The shell is rebuilt on every streamed update,
// and subscribing to it whole rendered the composer for each one.
const shellTitle = (shell: EnvironmentThreadShell | null): string | null => shell?.title ?? null;
const shellPurpose = (shell: EnvironmentThreadShell | null) => shell?.source.purpose;

/** The row shows only where the server understands it, and never on an advisor itself. */
export function threadAdvisorMenuVisible(input: {
  readonly capability: boolean;
  readonly purpose: string | null | undefined;
}): boolean {
  return input.capability && input.purpose !== "advisor";
}

/**
 * The review row shows only where the server understands it, never on an
 * advisor, and never on a review thread, which does not review itself.
 */
export function threadReviewMenuVisible(input: {
  readonly capability: boolean;
  readonly purpose: string | null | undefined;
  readonly title: string;
}): boolean {
  return (
    input.capability && input.purpose !== "advisor" && !isAdversarialReviewThreadTitle(input.title)
  );
}

/**
 * True for a saved thread whose machine can show its Advisor or Adversarial
 * review row (see the two checks above). A draft has no thread yet, so it
 * passes null. The menu-only trigger keeps the name "Advisor": wherever the
 * review row shows, the Advisor row does too.
 */
export function useThreadAdvisorRowAvailable(threadRef: ScopedThreadRef | null): boolean {
  const selected = useContext(SelectedThreadShell);
  const shellAtom =
    threadRef === null ? NO_THREAD_SHELL_ATOM : environmentThreadShells.threadShellAtom(threadRef);
  const liveTitle = useAtomValue(shellAtom, shellTitle);
  const livePurpose = useAtomValue(shellAtom, shellPurpose);
  const environment = useEnvironment(threadRef?.environmentId ?? null);
  const config = environment?.serverConfig;
  // As useThreadShell resolves it: a history selection stands in for a thread the live
  // index does not hold.
  const fallback =
    liveTitle === null ? resolveSelectedThreadShell(threadRef, null, selected) : null;
  const title = liveTitle ?? fallback?.title ?? null;
  const purpose = liveTitle !== null ? livePurpose : fallback?.source.purpose;
  if (threadRef === null || title === null || config?.settings == null) return false;
  const capabilities = config.environment?.capabilities;
  return (
    threadAdvisorMenuVisible({
      capability: capabilities?.advisor === true,
      purpose,
    }) ||
    threadReviewMenuVisible({
      capability: capabilities?.threadReviewMode === true,
      purpose,
      title,
    })
  );
}

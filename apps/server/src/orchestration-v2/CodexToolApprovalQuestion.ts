/**
 * A Codex MCP tool-call approval asked as a question (2026 review round 1,
 * finding 3).
 *
 * With `features.tool_call_mcp_elicitation` off, Codex 0.180.0 asks whether a
 * third-party MCP tool may run through `item/tool/requestUserInput` instead of
 * an MCP elicitation (`codex-rs/core/src/mcp_tool_call.rs:2115-2274`). The
 * question's id is `mcp_tool_call_approval_<call id>`, or
 * `codex-mcp-conversation-grant-<uuid>` when the answer may cover the
 * conversation (`mcp_tool_call.rs:2124-2128`). Codex runs the tool on any of
 * its Allow labels and aborts on `Cancel` or on no answer
 * (`mcp_tool_call.rs:2920-2952`). Such a card is an approval, so only the
 * person accepts it; `Cancel` stays open to every route.
 *
 * Kept free of orchestration imports: `CardAnswerGate` calls it.
 */
import {
  CODEX_MCP_INSTALL_QUESTION_ID,
  CODEX_MCP_INSTALL_SKIP,
  isCodexToolApprovalQuestionId,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
} from "@specweave-studio/contracts";

/** `MCP_TOOL_APPROVAL_CANCEL`, `mcp_tool_call.rs:1799`. */
export const CODEX_TOOL_APPROVAL_CANCEL = "Cancel";

const CODEX_DRIVER = "codex";

/** The question ids, shared with the shell's `personOnly` mark (contracts). */
export { isCodexToolApprovalQuestionId };

/** The card a question gate sees: its request, and its card once it has landed. */
export interface QuestionCard {
  readonly request: Pick<OrchestrationV2RuntimeRequest, "kind"> &
    Partial<Pick<OrchestrationV2RuntimeRequest, "nativeRequestRef">>;
  readonly item?: OrchestrationV2TurnItem | undefined;
}

/**
 * Whether a `user_input` card is a Codex MCP tool-call approval. A Codex
 * question whose card has not landed yet counts as one: the adapter emits the
 * request just before its card, and the gate fails closed in that moment.
 */
export function isCodexToolApprovalCard(card: QuestionCard): boolean {
  if (card.request.kind !== "user_input") return false;
  const item = card.item;
  if (item?.type === "user_input_request")
    return item.questions.some((question) => isCodexToolApprovalQuestionId(question.id));
  return item === undefined && card.request.nativeRequestRef?.driver === CODEX_DRIVER;
}

const CODEX_UNTURNED_PREFIX = "unturned:";

/**
 * The native id of a Codex prompt that came without a turn id. Such a prompt
 * may have been asked before the thread was raised to Full access, so only
 * the person may accept it (2026 review round 4).
 */
export const codexUnturnedNativeRequestId = (nativeId: string): string =>
  `${CODEX_UNTURNED_PREFIX}${nativeId}`;

/** Whether a request is a Codex prompt that came without a turn id. */
export function isCodexUnturnedPrompt(
  request: Partial<Pick<OrchestrationV2RuntimeRequest, "nativeRequestRef">>,
): boolean {
  const ref = request.nativeRequestRef;
  return ref?.driver === CODEX_DRIVER && ref.nativeId?.startsWith(CODEX_UNTURNED_PREFIX) === true;
}

/** Whether one answer value declines: `Cancel`, or the install question's skip. */
const declines = (questionId: string, value: unknown) =>
  value === CODEX_TOOL_APPROVAL_CANCEL ||
  (questionId === CODEX_MCP_INSTALL_QUESTION_ID && value === CODEX_MCP_INSTALL_SKIP);

/**
 * Whether answers to such a card accept it: any answer other than `Cancel`
 * (or the install question's "Continue anyway"), since Codex aborts on those
 * or on no answer. A decision other than decline or cancel is an accept too,
 * as on the app's own person-only cards.
 */
export const codexToolApprovalAnswersAccept = (
  answers: Readonly<Record<string, unknown>> | undefined,
): boolean =>
  Object.entries(answers ?? {}).some(([questionId, value]) =>
    (Array.isArray(value) ? value : [value]).some((one) => !declines(questionId, one)),
  );

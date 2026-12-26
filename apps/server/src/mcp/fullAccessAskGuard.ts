import type { ProviderInteractionMode, RuntimeMode } from "@specweave-studio/contracts";

import { takesRecommendedOptions } from "../provider/RuntimeInstructions.ts";

export interface AskUserQuestionLike {
  readonly header?: string | undefined;
  readonly question: string;
  readonly options: ReadonlyArray<{
    readonly label: string;
    readonly description?: string | undefined;
  }>;
}

export type FullAccessAskRefusalCategory =
  | "ordinary_computer_use"
  | "process_step_approval"
  | "agent_written_gate"
  | "verified_duplicate_cleanup";

export interface FullAccessAskRefusal {
  readonly category: FullAccessAskRefusalCategory;
  readonly message: string;
}

/**
 * Any must-ask safety boundary keeps its card on Full access. Checked before
 * every refusal pattern so a card that touches a real boundary is never blocked.
 */
const MUST_ASK_SIGNALS: ReadonlyArray<RegExp> = [
  // Credentials, sign-ins, passwords, lock screen, and protected OS prompts.
  /\b(?:password|passcode|passkey|2fa|two-factor|otp|touch id|face id|lock screen|keychain|password manager|1password|bitwarden|lastpass|dashlane|captcha|robot check|human verification|sign[- ]?in|log[- ]?in|oauth|api key|credentials?|secrets?|access token|refresh token|auth token)\b/i,
  /\b(?:unlock(?:ing)?\s+(?:the\s+)?(?:mac|screen|machine|device|keychain)|auth(?:entication)?\s+(?:change|flow|provider|migration|config|policy)|change\s+(?:the\s+)?auth)\b/i,
  /\b(?:system settings|system preferences|tcc|privacy (?:&|and) security|privacy consent|full disk access|screen recording|accessibility permission|macos permission|native permission|os permission)\b/i,
  // New spend, billing, and payment flows.
  /\b(?:new spend|spend(?:ing)?\s+money|payment|billing|purchase|checkout|check out|subscription|invoice|budget|credit cost|credits|paid plan|upgrade plan)\b|\$\s*\d/i,
  /\bcharge\s+(?:the\s+|my\s+|a\s+)?(?:card|account|\$|\d)/i,
  // Public posts, messages, emails, and DMs to people.
  /\b(?:public post|social(?: media)? post|send\s+(?:an?\s+)?(?:email|mail|message|dm|slack|reply|outreach))\b/i,
  /\b(?:post|publish|tweet|share|send|reply|schedule|upload)\b[^.!?\n]{0,60}\b(?:publicly|public|social|twitter|instagram|tiktok|linkedin|threads|reddit|facebook|youtube|telegram|discord|slack|email|mail|dm)\b/i,
  /\b(?:post|publish|tweet)\s+(?:to|on)\s+x\b/i,
  // Data and schema migrations or destructive production DB changes.
  /\b(?:data migration|schema migration|database migration|prod(?:uction)?\s+(?:db|database|data)|drop table|truncate|alter table)\b/i,
  // Discarding unique or unsaved work and irreversible Git operations.
  /\b(?:unsaved work|unsaved changes|exists nowhere else|no other copy|only copy|unbacked[- ]?up|cannot be recovered|irreversible|permanent(?:ly)?\s+delete|force[- ]?push|push(?:ing)?\s+to\s+main|reset --hard|discard(?:ing)?\s+(?:unique|uncommitted|unsaved|local)\s+work)\b/i,
  // Deleting or shutting down cloud resources, accounts, domains, or OAuth apps.
  /\b(?:cloud project|billing account|oauth app)\b/i,
  /\b(?:delete|shut ?down|close|terminate|destroy|remove)\s+(?:the\s+|a\s+|my\s+|this\s+|an?\s+)?(?:cloud|gcp|google cloud|cloudflare|hetzner|aws|apple|clerk|stripe|vercel|supabase|github)\b/i,
  /\b(?:delete|shut ?down|close|terminate|destroy)\s+(?:the\s+|a\s+|my\s+|this\s+|an?\s+)?(?:domain|account|organization|org|cluster|vm|instance)\b/i,
  // Another person's device, physical-only checks, legal/rights confirmations.
  /\b(?:another person(?:'s)?|someone else(?:'s)?\s+(?:device|machine|account|computer|phone)|physical check|only (?:a human|you) can|legal|copyright|license agreement|trademark|nda|terms of service|rights clearance)\b/i,
  // Limits or stop rules the user themselves set.
  /\b(?:you (?:asked|told|ruled|instructed|set|requested|specified|said)|your (?:rule|limit|instruction|constraint|ban|stop|directive)|per your|outright ban)\b/i,
];

const PERMISSION_FRAMING =
  /\b(?:may i|can i|should i|do you (?:authorize|allow|approve|want me to)|ok(?:ay)? (?:to|if i)|permission to|authorize me to|approve|approval to|go ahead (?:and|with)|proceed (?:to|with)|want me to|ready to)\b/i;

const IMPERATIVE_PROCESS_START =
  /^(?:merge|run|re-?run|re-?scan|start|continue|resume|retry|install|commit|push|close|complete|review|re-review)\b/i;

const ORDINARY_WINDOW_ACTION =
  /\b(?:minimize|minimise|hide|move|resize|reposition|restore|unminimize|arrange|tile|snap|bring\s+to\s+front|put\s+back|focus|activate|raise)\b[^.!?\n]{0,80}\b(?:windows?|finder|apps?|applications?|powerpoint|keynote|quicktime|preview|vlc|safari|chrome|browser|players?|desktop)\b/i;

const ORDINARY_WINDOW_BLOCKER =
  /\b(?:ordinary windows?|finder window|desktop windows?|background windows?|preserved [\w -]{1,40} window|window occupies the screen|writes?\s+\.ds_store|\.ds_store files?)\b/i;

const ORDINARY_OPEN_OR_SWITCH =
  /\b(?:open|switch\s+to|launch)\b[^.!?\n]{0,80}\b(?:finder|powerpoint|keynote|quicktime|preview|vlc|player|video|recording|file|folder|window|ordinary app)\b/i;

const AGENT_WRITTEN_GATE =
  /\b(?:the brief (?:says|forbids|prohibits|blocks|requires|stops)|delegated brief|coordinator(?:'s)? brief|worker brief|blocked at gate \d+|gate \d+\b[^.!?\n]{0,60}\b(?:block|stop|fail|wait|preserve|occup)|hard stop\b[^.!?\n]{0,60}\b(?:brief|gate|window|script|check))\b/i;

const PROCESS_STEP_TARGETS: ReadonlyArray<RegExp> = [
  /\bmerge\b[^.!?\n]{0,60}\b(?:pr|pull request)\b/i,
  /\b(?:review|re-review|review round|adversarial review)\b/i,
  /\b(?:re-?scan|re-?run|retry|run|execute)\b[^.!?\n]{0,60}\b(?:tests?|suite|checks?|ci|lint|build|typecheck|skills?|verification|verify|pass)\b/i,
  /\b(?:git\s+(?:commit|push|branch|checkout|rebase|tag|config)|commit\b[^.!?\n]{0,40}\b(?:changes|files|work|branch)|create\s+(?:a\s+)?branch|push\s+(?:the\s+)?branch|open\s+(?:a\s+)?(?:pr|pull request)|author\s+email)\b/i,
  /\binstall(?:ing)?\b[^.!?\n]{0,60}\b(?:locked\s+)?(?:dependencies|deps|packages|node_modules|lockfile)\b/i,
  /\b(?:start|begin|continue|resume|proceed with|close|complete|finish)\b[^.!?\n]{0,60}\b(?:planned work|the plan|the task|the increment|the implementation|next task|next step)\b/i,
];

const DELETE_VERB = /\b(?:delete|remove|clean ?up|prune|purge)\b/i;
const VERIFIED_DUPLICATE =
  /\b(?:matching checksum|same checksum|verified (?:backup|copy)|second copy|duplicate (?:files?|backups?|copies)|already backed up|identical copy)\b/i;

function normalizeText(parts: ReadonlyArray<string | undefined>): string {
  return parts
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join("\n")
    .replaceAll(/\s+/g, " ")
    .trim();
}

function hasMustAskSignal(text: string): boolean {
  return MUST_ASK_SIGNALS.some((pattern) => pattern.test(text));
}

function asksRoutineProcessStep(
  questions: ReadonlyArray<AskUserQuestionLike>,
  questionText: string,
): boolean {
  const hasFraming =
    PERMISSION_FRAMING.test(questionText) ||
    questions.some((q) => IMPERATIVE_PROCESS_START.test(q.question.trim()));
  if (!hasFraming) return false;
  return PROCESS_STEP_TARGETS.some((pattern) => pattern.test(questionText));
}

/**
 * Enforces the Full access decision policy at the `ask_user` card boundary.
 * Returns null when the thread is not on Full access outside plan mode, when
 * any safety boundary applies, or when the question is not an avoidable card.
 */
export function fullAccessAskRefusal(input: {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly questions: ReadonlyArray<AskUserQuestionLike>;
}): FullAccessAskRefusal | null {
  if (
    !takesRecommendedOptions({
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
    })
  ) {
    return null;
  }

  const questionText = normalizeText(input.questions.flatMap((q) => [q.header, q.question]));
  const combinedText = normalizeText(
    input.questions.flatMap((q) => [
      q.header,
      q.question,
      ...q.options.flatMap((option) => [option.label, option.description]),
    ]),
  );

  if (combinedText.length === 0 || hasMustAskSignal(combinedText)) {
    return null;
  }

  if (
    ORDINARY_WINDOW_ACTION.test(questionText) ||
    ORDINARY_WINDOW_BLOCKER.test(combinedText) ||
    (PERMISSION_FRAMING.test(questionText) && ORDINARY_OPEN_OR_SWITCH.test(questionText))
  ) {
    return {
      category: "ordinary_computer_use",
      message:
        "This thread has Full access: do ordinary computer use (minimize, move, resize or restore windows including Finder, switch apps, open files and players) without asking the user, then put windows back and never close unsaved work. Only ask for protected system prompts, passwords, System Settings, macOS permissions, or unsaved work.",
    };
  }

  if (AGENT_WRITTEN_GATE.test(combinedText)) {
    return {
      category: "agent_written_gate",
      message:
        "This thread has Full access: an agent-written brief gate or prohibition (not set by the user) must not become a user question card. Take the sensible reversible option and keep going, or send it back to the agent that wrote the brief with studio_thread_send.",
    };
  }

  if (DELETE_VERB.test(combinedText) && VERIFIED_DUPLICATE.test(combinedText)) {
    return {
      category: "verified_duplicate_cleanup",
      message:
        "This thread has Full access: removing local files whose second copy is already verified needs no user question card. Proceed if part of the task, or list optional cleanup under **Recommended follow-ups:** in the final report.",
    };
  }

  if (asksRoutineProcessStep(input.questions, questionText)) {
    return {
      category: "process_step_approval",
      message:
        "This thread has Full access: do not ask the user to approve routine process steps (merging a green PR, reviews or re-reviews, rescans, tests, scoped Git work, locked dependency installs, or starting, continuing, retrying or closing assigned work). Take the recommended option and keep going.",
    };
  }

  return null;
}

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
 * Any must-ask safety boundary keeps its card on Full access. Checked across the
 * full card before every refusal pattern so a card that touches a real boundary
 * is never blocked.
 */
const MUST_ASK_SIGNALS: ReadonlyArray<RegExp> = [
  // Credentials, sign-ins, passwords, lock screen, and protected OS prompts.
  /\b(?:password|passcode|passkey|2fa|two-factor|otp|touch id|face id|lock screen|keychain|password manager|1password|bitwarden|lastpass|dashlane|captcha|robot check|human verification|sign[- ]?in|log[- ]?in|oauth|api key|credentials?|secrets?|access token|refresh token|auth token|sso|jwt|rbac|session cookies?)\b/i,
  /\b(?:unlock(?:ing)?\s+(?:the\s+)?(?:mac|screen|machine|device|keychain)|auth(?:entication|orization)?\s+(?:changes?|flows?|providers?|migrations?|configs?|polic(?:y|ies)|middleware|layers?|guards?|handlers?|logic|systems?|modules?|checks?|prs?|pull requests?)|(?:change|changes|changing|changed|modify|modifies|modifying|modified|update|updates|updating|updated|refactor|refactors|refactoring|refactored|rewrite|rewrites|rewriting|rewritten|touch|touches|touching|edit|edits|editing|alter|alters|altering|disable|disables|disabling|disabled|remove|removes|removing|removed|delete|deletes|deleting|deleted|drop|drops|dropping|dropped|bypass|bypasses|bypassing|bypassed|replace|replaces|replacing|replaced|strip|strips|stripping|stripped|weaken|weakens|weakening|weakened|relax|relaxes|relaxing|relaxed|turn(?:s|ing|ed)?\s+off|add|adds|adding|added|switch|switches|switching|switched|migrate|migrates|migrating|migrated)\b[^.!?\n]{0,35}\b(?:auth|authentication|authorization))\b/i,
  /\b(?:system settings|system preferences|tcc|privacy (?:&|and) security|privacy consent|full disk access|screen recording|accessibility permission|macos permission|native permission|os permission)\b/i,
  // New spend, billing, and payment flows (USD and non-USD).
  /\b(?:new spend|spend(?:ing)?\s+money|payment|billing|purchase|checkout|check out|subscription|invoice|budget|credit cost|credits|paid plan|upgrade plan)\b|[$€£¥]\s*\d|\b\d+(?:[.,]\d+)?\s*(?:usd|eur|gbp|dollars?|euros?|pounds?)\b|\bcosts?\s+(?:[$€£¥]|\d)/i,
  /\bcharge\s+(?:the\s+|my\s+|a\s+)?(?:card|account|[$€£¥]|\d)/i,
  // Public posts, messages, emails, and DMs to people (singular and plural).
  /\b(?:public posts?|social(?: media)? posts?|send(?:ing)?\s+(?:an?\s+|the\s+|these\s+|those\s+|this\s+|out\s+)?(?:emails?|mails?|messages?|dms?|slacks?|replies|reply|outreach))\b/i,
  /\b(?:post|publish|tweet|share|send|reply|schedule|upload)\b[^.!?\n]{0,60}\b(?:publicly|public|social|twitter|instagram|tiktok|linkedin|threads|reddit|facebook|youtube|telegram|discord|slack|emails?|mails?|dms?)\b/i,
  /\b(?:post|publish|tweet)\s+(?:to|on)\s+x\b/i,
  // Data, schema, and ORM migrations or destructive production DB changes.
  /\b(?:(?:data|schema|database|db|sql|prisma|drizzle|alembic|knex|typeorm|flyway|liquibase)\s+migrations?|(?:run|apply|execute|push)\s+(?:the\s+|pending\s+|new\s+|all\s+)?migrations?|prod(?:uction)?\s+(?:db|database|data)|drop table|truncate|alter table)\b/i,
  // Discarding unique or unsaved work and irreversible Git operations.
  /\b(?:unsaved\s+(?:work|changes|edits?|files?|documents?|docs?|presentations?|decks?|slides?|drafts?|buffers?|tabs?|notes?|projects?)|exists nowhere else|no other copy|only copy|unbacked[- ]?up|cannot be recovered|irreversible|permanent(?:ly)?\s+delete|force[- ]?push|push(?:ing)?\s+(?:to\s+)?(?:origin\s+)?(?:main|master)|reset\s+--hard|git\s+branch\s+-D|git\s+clean\s+-[a-z]*f|git\s+checkout\s+--\s+\.|discard(?:ing)?\s+(?:unique|uncommitted|unsaved|local)\s+work)\b/i,
  /\b(?:git(?:\s+(?:-C|--git-dir|--work-tree)\s+\S+)*\s+)?push(?:ing)?\b[^\n]{0,80}(?:--force(?:-with-lease)?\b|\s-[a-z]*f[a-z]*\b|--delete\b|\s-[a-z]*d[a-z]*\b|--mirror\b|--prune\b|\s\+\S+|\s:\S+|\b(?:main|master)\b)/i,
  // Deleting or shutting down cloud resources, accounts, domains, or OAuth apps.
  /\b(?:cloud project|billing account|oauth app)s?\b/i,
  /\b(?:delete|shut ?down|close|terminate|destroy|remove|drop|decommission|tear ?down|clean ?up|prune|purge|wipe|empty)\b[^.!?\n]{0,60}\b(?:cloud|gcp|google cloud|cloudflare|hetzner|aws|azure|firebase|digitalocean|s3(?:\s+bucket)?|r2(?:\s+bucket)?|rds|ec2|lambda|dynamodb|dns(?:\s+records?)?|apple|clerk|stripe|vercel|supabase|github\s+(?:org|repo|account)|domains?|accounts?|organizations?|orgs?|clusters?|vms?|instances?|workers?|buckets?)\b/i,
  // Another person's device, physical-only checks, legal/rights confirmations.
  /\b(?:another person(?:'s)?|someone else(?:'s)?\s+(?:device|machine|account|computer|phone)|physical check|only (?:a human|you) can|legal|copyright|license agreement|trademark|nda|terms of service|rights clearance)\b/i,
  // Limits or stop rules the user themselves set.
  /\b(?:you (?:asked|told|ruled|instructed|set|requested|specified|said)|your (?:rule|limit|instruction|constraint|ban|stop|directive)|per your|outright ban)\b/i,
];

const PERMISSION_FRAMING =
  /\b(?:may i|can i|should i|do you (?:authorize|allow|approve|want me to)|ok(?:ay)? (?:to|if i)|permission to|authorize me to|approve|approval to|go ahead (?:and|with)|proceed (?:to|with)|want me to|ready to)\b/i;

const IMPERATIVE_PROCESS_START =
  /^(?:merge|run|re-?run|re-?scan|start|continue|resume|retry|install|commit|push|close|complete|review|re-review|delete|remove|clean ?up|minimize|minimise|hide|restore|open|switch)\b/i;

const PRODUCT_WINDOW_BEHAVIOR_QUESTION =
  /\b(?:(?:make|have|let)\s+the\s+app\b|on\s+(?:launch|startup|boot|resume)|window\s+(?:position|size|bounds|state|layout|geometry)|(?:remember|save|persist)\s+(?:the\s+)?(?:last\s+)?window)\b/i;

const ORDINARY_WINDOW_ACTION =
  /\b(?:minimize|minimise|hide|move|resize|reposition|restore|unminimize|arrange|tile|snap|bring\s+to\s+front|put\s+back|focus|activate|raise)\b[^.!?\n]{0,80}\b(?:windows?|finder|apps?|applications?|powerpoint|keynote|quicktime|preview|vlc|safari|chrome|browser|players?|desktop)\b/i;

const ORDINARY_WINDOW_BLOCKER =
  /\b(?:ordinary windows?|finder window|desktop windows?|background windows?|preserved [\w -]{1,40} window|window occupies the screen|(?:finder|opening|browse|browsing|inspecting)\b[^.!?\n]{0,40}\.ds_store|writes?\s+\.ds_store)\b/i;

const ORDINARY_OPEN_OR_SWITCH =
  /\b(?:open|switch\s+to|launch)\b[^.!?\n]{0,80}\b(?:finder|powerpoint|keynote|quicktime|preview|vlc|player|video|recording|file|folder|window|ordinary app)\b/i;

const AGENT_WRITTEN_GATE =
  /\b(?:the brief (?:forbids|prohibits|blocks|stops|forbade|prohibited|says\s+(?:not\s+to|to\s+(?:stop|halt|block|wait|avoid|preserve|keep\b[^.!?\n]{0,40}\bout))|requires\s+(?:stopping|halting|waiting|approval|confirmation))|delegated brief|coordinator(?:'s)? brief|worker brief|blocked at gate \d+|gate \d+\b[^.!?\n]{0,60}\b(?:block|stop|fail|wait|preserve|occup)|hard stop\b[^.!?\n]{0,60}\b(?:brief|gate|window|script|check))\b/i;

const PROCESS_STEP_TARGETS: ReadonlyArray<RegExp> = [
  /\bmerge\b[^.!?\n]{0,60}\b(?:pr|pull request)\b/i,
  /\b(?:(?:code|pr|pull request|adversarial|cross[- ]?family|independent|final|another|second)\s+review|re-?review|review\s+round|run\s+(?:a\s+|the\s+)?review)\b/i,
  /\b(?:re-?scan|re-?run|retry|run|execute)\b[^.!?\n]{0,60}\b(?:tests?|suite|checks?|ci|lint|build|typecheck|skills?|verification|verify|pass)\b/i,
  /\b(?:git\s+(?:commit|push|branch|checkout|rebase|tag|config)|commit\b[^.!?\n]{0,40}\b(?:changes|files|work|branch)|create\s+(?:a\s+)?branch|push\s+(?:the\s+)?branch|open\s+(?:a\s+)?(?:pr|pull request)|author\s+email)\b/i,
  /\binstall(?:ing)?\b[^.!?\n]{0,60}\b(?:locked\s+)?(?:dependencies|deps|packages|node_modules|lockfile)\b/i,
  /\b(?:start|begin|continue|resume|proceed with|close|complete|finish)\b[^.!?\n]{0,60}\b(?:planned work|the plan|the task|the increment|the implementation|next task|next step)\b/i,
];

const DELETE_VERB = /\b(?:delete|remove|clean ?up|prune|purge)\b/i;
const VERIFIED_DUPLICATE =
  /\b(?:matching checksum|same checksum|verified (?:backup|copy)|second copy|duplicate (?:files?|backups?|copies)|already backed up|identical copy)\b/i;

function normalizeSegment(part: string): string {
  return part.replaceAll(/[^\S\n]+/g, " ").trim();
}

/**
 * Joins non-empty segments with `\n` while collapsing only horizontal whitespace
 * inside each segment so `[^.!?\n]` patterns never bleed across headers,
 * options, or separate questions.
 */
function normalizeText(parts: ReadonlyArray<string | undefined>): string {
  return parts
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .map(normalizeSegment)
    .join("\n");
}

function hasMustAskSignal(text: string): boolean {
  return MUST_ASK_SIGNALS.some((pattern) => pattern.test(text));
}

function classifyAvoidableQuestion(question: AskUserQuestionLike): FullAccessAskRefusal | null {
  const questionOnly = normalizeSegment(question.question);
  const questionText = normalizeText([question.header, question.question]);
  const combinedQuestionText = normalizeText([
    question.header,
    question.question,
    ...question.options.flatMap((option) => [option.label, option.description]),
  ]);

  if (questionOnly.length === 0) {
    return null;
  }

  const hasFraming =
    PERMISSION_FRAMING.test(questionOnly) || IMPERATIVE_PROCESS_START.test(questionOnly);

  if (
    hasFraming &&
    !PRODUCT_WINDOW_BEHAVIOR_QUESTION.test(questionOnly) &&
    (ORDINARY_WINDOW_ACTION.test(questionOnly) ||
      ORDINARY_WINDOW_BLOCKER.test(combinedQuestionText) ||
      ORDINARY_OPEN_OR_SWITCH.test(questionOnly))
  ) {
    return {
      category: "ordinary_computer_use",
      message:
        "This thread has Full access: do ordinary computer use (minimize, move, resize or restore windows including Finder, switch apps, open files and players) without asking the user, then put windows back and never close unsaved work. Only ask for protected system prompts, passwords, System Settings, macOS permissions, or unsaved work.",
    };
  }

  if (AGENT_WRITTEN_GATE.test(combinedQuestionText)) {
    return {
      category: "agent_written_gate",
      message:
        "This thread has Full access: an agent-written brief gate or prohibition (not set by the user) must not become a user question card. Take the sensible reversible option and keep going, or send it back to the agent that wrote the brief with studio_thread_send.",
    };
  }

  if (
    hasFraming &&
    DELETE_VERB.test(questionOnly) &&
    VERIFIED_DUPLICATE.test(combinedQuestionText)
  ) {
    return {
      category: "verified_duplicate_cleanup",
      message:
        "This thread has Full access: removing local files whose second copy is already verified needs no user question card. Proceed if part of the task, or list optional cleanup under **Recommended follow-ups:** in the final report.",
    };
  }

  if (hasFraming && PROCESS_STEP_TARGETS.some((pattern) => pattern.test(questionText))) {
    return {
      category: "process_step_approval",
      message:
        "This thread has Full access: do not ask the user to approve routine process steps (merging a green PR, reviews or re-reviews, rescans, tests, scoped Git work, locked dependency installs, or starting, continuing, retrying or closing assigned work). Take the recommended option and keep going.",
    };
  }

  return null;
}

/**
 * Enforces the Full access decision policy at the user-question card boundary.
 * Returns null when the thread is not on Full access outside plan mode, when
 * any safety boundary applies, or when any question in the card is legitimate.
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

  if (input.questions.length === 0) {
    return null;
  }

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

  let firstRefusal: FullAccessAskRefusal | null = null;
  for (const question of input.questions) {
    const refusal = classifyAvoidableQuestion(question);
    if (refusal === null) {
      return null;
    }
    firstRefusal ??= refusal;
  }

  return firstRefusal;
}

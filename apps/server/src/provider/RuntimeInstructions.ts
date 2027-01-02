// @effect-diagnostics nodeBuiltinImport:off -- A synchronous digest for an environment value built per spawn.
import type {
  ProviderInteractionMode,
  ResponseStyle,
  RuntimeMode,
} from "@specweave-studio/contracts";

import * as NodeCrypto from "node:crypto";

import { ACCOUNT_HOME_MARKER_ENV, MAIN_ACCOUNT_ID } from "@specweave-studio/shared/accountHomes";
import type * as Redacted from "effect/Redacted";
import { currentCliName } from "../cli/cliName.ts";
import { inheritedAccountHomeEnvironment } from "../accountHome.ts";
import {
  type McpProviderSessionConfig,
  threadCliCredentialEnvironment,
} from "../mcp/McpProviderSession.ts";
import { processOwnerEnvironment } from "../processOwner.ts";
import { withGitHubSpawnEnvironment } from "../sourceControl/gitHubSpawnEnvironment.ts";

/**
 * Set on every provider process Persi starts, so Playwright stays out of
 * its debugger and never opens an HTML report window whatever the agent runs.
 * Cursor's SDK runs inside the server process and Managed Agents run remotely,
 * so neither has a child environment to set. The prose below covers what an
 * environment variable cannot.
 */
export const HEADLESS_BROWSER_ENVIRONMENT = {
  PWDEBUG: "0",
  PLAYWRIGHT_HTML_OPEN: "never",
} as const;

/**
 * `environment` with HEADLESS_BROWSER_ENVIRONMENT applied last, so an inherited
 * or provider-supplied value cannot turn it off. Every provider spawn site uses
 * this; scripts/studio-brand-audit.mjs and providerSpawnSites.test.ts check it.
 */
export function withHeadlessBrowserEnvironment(
  environment: NodeJS.ProcessEnv | undefined,
): NodeJS.ProcessEnv {
  return { ...environment, ...HEADLESS_BROWSER_ENVIRONMENT };
}

/** The thread, tool and model an agent process works for. */
export interface SpecweaveAgentIdentity {
  readonly threadId: string;
  /** SpecWeave's tool slug: claude, codex, pi, opencode, grok and so on. */
  readonly tool: string;
  readonly model?: string | undefined;
}

/**
 * SpecWeave's claim-name scope for one thread: `<tool>@<host>#<scope>`, so two
 * threads of one tool on one computer never hold one task. Two accounts that
 * imported the same session share thread ids, so the account home is part of
 * it. Short, because the name shows on every board line.
 */
export function specweaveAgentScope(
  threadId: string,
  homeId: string = inheritedAccountHomeEnvironment()[ACCOUNT_HOME_MARKER_ENV] ?? MAIN_ACCOUNT_ID,
): string {
  return NodeCrypto.createHash("sha256")
    .update(`${homeId}\0${threadId}`)
    .digest("hex")
    .slice(0, 12);
}

/**
 * What SpecWeave reads to bind its ledger and hooks to this thread. An unknown
 * model is "" rather than absent, so a value inherited from the server's own
 * environment cannot name the wrong model. An older SpecWeave ignores the scope.
 */
export function specweaveAgentEnvironment(identity: SpecweaveAgentIdentity): {
  readonly SPECWEAVE_STUDIO_THREAD_ID: string;
  readonly SPECWEAVE_TOOL: string;
  readonly SPECWEAVE_MODEL: string;
  readonly SPECWEAVE_AGENT_SCOPE: string;
  readonly [name: string]: string;
} {
  const accountHome = inheritedAccountHomeEnvironment();
  return {
    SPECWEAVE_STUDIO_THREAD_ID: identity.threadId,
    SPECWEAVE_TOOL: identity.tool,
    SPECWEAVE_MODEL: identity.model ?? "",
    SPECWEAVE_AGENT_SCOPE: specweaveAgentScope(
      identity.threadId,
      accountHome[ACCOUNT_HOME_MARKER_ENV] ?? MAIN_ACCOUNT_ID,
    ),
    // An extra account's home and marker (2005), so a Codex `inherit = "core"` shell or an
    // instance environment cannot send `specweave-studio` to the main account's server.
    ...accountHome,
    // Beside the thread id, so cleanup can tell this copy's processes from another copy's.
    ...processOwnerEnvironment(),
  };
}

/**
 * `environment` with specweaveAgentEnvironment applied last, plus Persi's
 * GitHub access as it is at this spawn (see gitHubSpawnEnvironment.ts), so a
 * copy or removal reaches the next session without rebuilding the adapter. Every
 * spawn site that has a per-thread environment uses it; providerSpawnSites.test.ts
 * checks.
 */
export function withSpecweaveAgentEnvironment(
  environment: NodeJS.ProcessEnv | undefined,
  identity: SpecweaveAgentIdentity,
  token?: Redacted.Redacted<string>,
): NodeJS.ProcessEnv {
  const env = { ...environment, ...specweaveAgentEnvironment(identity) };
  return withGitHubSpawnEnvironment(env, token);
}

/** A TOML basic string: Codex parses each `-c` value as TOML. */
function tomlString(value: string): string {
  return `"${value.replace(/["\\\u0000-\u001f\u007f]/gu, (char) =>
    char === '"' || char === "\\"
      ? `\\${char}`
      : `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  )}"`;
}

/**
 * Codex `-c` overrides that hand specweaveAgentEnvironment to its shell
 * commands. Codex builds each command's environment from
 * `shell_environment_policy`, so under `inherit = "core"` the process
 * variables never reach a `specweave` run from the model's shell, its `!`
 * shell or a `spawn_agent` child. `set` entries are applied after inheritance
 * and the default excludes, and each dotted key merges into the user's own
 * `[shell_environment_policy.set]`, keeping `inherit` and their entries. A
 * user `include_only` list still filters them afterwards; it is left alone,
 * since an array override would replace the user's list rather than extend it.
 */
export function codexShellEnvironmentArgs(identity: SpecweaveAgentIdentity): string[] {
  return Object.entries(specweaveAgentEnvironment(identity)).flatMap(([name, value]) => [
    "-c",
    `shell_environment_policy.set.${name}=${tomlString(value)}`,
  ]);
}

/**
 * The same identity as `thread/start`, `thread/resume` and `thread/fork` config
 * entries. One Codex app-server serves every thread of a provider instance, so
 * the process-level `-c` overrides name only the thread that opened it; each
 * thread's own config layers above them and names the thread that runs the
 * command. Without it a delegated worker's `specweave` ledger writes bind the
 * coordinator, and the worker reads as having changed code without an increment.
 */
export function codexThreadShellEnvironmentConfig(
  identity: SpecweaveAgentIdentity,
  /**
   * The thread's own MCP credential, for `specweave-studio` calls from its
   * shell. It rides only on this per-thread config, sent over the
   * app-server's stdin; codexShellEnvironmentArgs puts its values on the
   * command line, so it never carries one.
   */
  credential?: Pick<McpProviderSessionConfig, "endpoint" | "cliAuthorizationHeader">,
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries({
      ...specweaveAgentEnvironment(identity),
      ...threadCliCredentialEnvironment(credential),
    }).map(([name, value]) => [`shell_environment_policy.set.${name}`, value]),
  );
}

/**
 * Child-process `env`/`extendEnv` options with the headless variables applied.
 * Without an explicit environment the child inherits the server's, so the
 * variables extend it rather than replace it.
 */
export function headlessChildProcessEnvironment(options: {
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly extendEnv?: boolean | undefined;
}): { readonly env: NodeJS.ProcessEnv; readonly extendEnv: boolean } {
  return options.env === undefined
    ? { env: { ...HEADLESS_BROWSER_ENVIRONMENT }, extendEnv: true }
    : { env: withHeadlessBrowserEnvironment(options.env), extendEnv: options.extendEnv ?? false };
}

export const STUDIO_HEADLESS_INSTRUCTIONS = `<browser_automation>
Run every automated browser check, screenshot, recording and scraper headless (headless: true; Python headless=True) and save evidence to files. Never fall back to a visible browser, Inspector, DevTools or the user's own browser without the user's approval. Stop only processes you started, by PID. Pass this rule to agents you delegate to.
</browser_automation>`;

/**
 * Four threads running full suites at once, each in its own clone, put a
 * 16-core machine at a load of 54. See docs/operations/heavy-checks.md.
 */
export const STUDIO_HEAVY_CHECKS_INSTRUCTIONS = `<heavy_checks>
Run full lint, typecheck and test suites only through \`persi checks run -- <command>\`, inside the copy from \`persi checks copy <repository> --ref <ref>\`. Never clone the repository per thread. Run renders and game-engine builds in your own checkout with \`--lane render\`.
</heavy_checks>`;

/** The same rule with the command name this machine has. scripts/studio-agent-eval reads the constant. */
export const heavyChecksInstructions = (cli: string = currentCliName()): string =>
  STUDIO_HEAVY_CHECKS_INSTRUCTIONS.replaceAll("`persi ", `\`${cli} `);

/**
 * Prefer a render service before placing work on a user's machine. An idle
 * machine is only a fallback when the user has approved it.
 * RuntimeInstructions.test.ts caps its length.
 */
export const STUDIO_MEDIA_GENERATION_INSTRUCTIONS = `<media_generation>
When a connected MCP server can generate images, audio, video or 3D or handle heavy edits and renders, use it (e.g. Higgsfield). Respect spending limits. Make a cheap draft first. Run a long ffmpeg, Blender or Remotion render (over a minute) only when no connected server can do the job, and say so. For those jobs, prefer an idle machine the user approved.
</media_generation>`;

/**
 * On December 6, 2026 an assistant thread shut down the owner's Google Cloud
 * project in their Chrome as "cleanup" and the provider mailed a deletion
 * warning. Every agent on every provider gets this on every turn, with or
 * without the studio-code tools; chrome_click also holds such a click for the
 * person (cloudDeleteApproval.ts). RuntimeInstructions.test.ts caps its length.
 */
export const STUDIO_CLOUD_RESOURCES_INSTRUCTIONS = `<cloud_resources>
Never delete, shut down or close a cloud project, account, billing account, organization, domain or OAuth app (Google Cloud, Cloudflare, Hetzner, AWS, Apple, Clerk and the like) by any route (browser, computer use, CLI or API) without the user's approval, through ask_user when you have it. This holds for one you created minutes ago and one that can be restored; "cleanup" is not approval. Otherwise leave it and name it in your report. Pass this rule to agents you delegate to.
</cloud_resources>`;

/**
 * The thread's own branch pull request is detected by ThreadPullRequestService,
 * so only pull requests the server cannot see need the tool.
 */
const PULL_REQUEST_LINKING_INSTRUCTIONS = `<pull_requests>
Persi tracks the pull request for this thread's own branch by itself. Register any other pull request you open or work on (each stack layer, another repository) with link_pull_request when that tool is available. To monitor one, call watch_pull_request and end your turn instead of polling; call unwatch_pull_request before handing the work back.
</pull_requests>`;

const STUDIO_OUTPUT_FORMATTING_INSTRUCTIONS = `<output_formatting>
Write dates with the month name, day and year (October 17, 2026), not ISO timestamps; give times in the user's timezone when known, otherwise the source's; never guess one. Leave code, commands, paths, URLs, identifiers, data and quoted errors exactly as they are.
One chart fence per total. 2-8 nonnegative numbers, one unit, up to 3 decimals, no commas. Use stack for parts (% must total 100), bars for independent values or rates.
\`\`\`chart
stack | Storage | GB
Used | 80
Free | 20
\`\`\`
Fences \`\`\`status (\`ok|warn|fail: label | detail\`), \`\`\`kv (\`key: value\`) and \`\`\`json render as cards.
</output_formatting>`;

/**
 * Plain-prose rules for both response styles, adapted from a subset of unslop
 * by Lauren Tan (pstack, MIT) plus the "what makes this look machine-generated?"
 * self-check from its earlier versions. See third-party-licenses.config.json.
 * Every agent receives this on every turn, so keep it short;
 * RuntimeInstructions.test.ts caps its length.
 */
export const STUDIO_WRITING_INSTRUCTIONS = `<writing>
- Take a position and say why; hedge only real uncertainty.
- Be specific: a number, file or command, not an adverb.
- Cut puffery, praise, closing offers, chatbot phrases ("Certainly!") and stock -ing tails ("ensuring...").
- Avoid em dashes; use a period or comma. Concise means fewer sentences, not dropped articles, verbs or spaces.
- Write short sentences, one idea each, in common words and the active voice.
- Before sending, ask what makes this look machine-generated, and fix it.
</writing>`;

/**
 * Shared by both styles. The user's attention is the bottleneck and tokens are
 * cheap, so results arrive in the form that is quickest to grasp: Karpathy's
 * ladder of controlled English, diagram, HTML page and explainer video (X post,
 * October 2, 2026). Anton made it the standing rule on December 9, 2026: lead
 * with the visual, keep one-line answers plain. The explainer viewer rule is
 * Alex Albert's prompt tip (X post, December 24, 2026). Chat and reports render chart and Mermaid fences,
 * Markdown images and videos, and html_render pages and show_visual diagrams inline; the file rule keeps
 * written reports from reading as one glued paragraph. Every turn carries
 * this block; RuntimeInstructions.test.ts caps its length.
 */
export const STUDIO_PRESENTATION_INSTRUCTIONS = `<presentation>
The user's attention is scarce and tokens are cheap: lead with the visual that explains the result fastest, then 1-3 sentences.
- One-line answers stay plain text. Prefer a diagram to a paragraph whenever the result has more than one part.
- In chat and reports, stack capacities, partitions, layers and shares. Persi adds percentages. Match each total, count shared space once and label gaps as separate parts. Use bars for small comparisons, Mermaid line charts for trends and show_visual for custom charts.
- Use short tables for qualitative lookups, mixed units or large sets. Flows, architecture, state, plans and before/after get a show_visual or Mermaid diagram (whiteboard_write when available, for an editable Excalidraw board). Give UI changes a screenshot.
- A decision the user must make, a review or a large result gets a designed HTML page (html_render when available, preview first) with visuals and the checks run.
- To show how something works, animate the diagram in an HTML page; make a narrated explainer video when asked. Its viewer has no context and watches once, quickly: 2-3 ideas, told as to a friend, punchy lines only for a few big moments.
- Check every arrow, number and label in a visual against its source.
- If the user skipped a long reply, walk them through it one step at a time.
- In Markdown files you write, separate paragraphs with a blank line, keep a space between a label and its value (HTTP 200), and put hashes, paths and commands in backticks.
</presentation>`;

/**
 * Shared by both styles. Reports belong to Persi, whatever the provider:
 * on November 13, 2026 a worker passed a claude.ai artifact link from a Claude
 * desktop session straight into its reply, where it opened only for that Claude
 * account. Saved reports open in the app's own viewer and list on the
 * Artifacts shelf. RuntimeInstructions.test.ts caps its length.
 */
export const STUDIO_REPORTS_INSTRUCTIONS = `<reports>
Keep charts in saved reports. Documents you make or cite live in Persi: save each as a report with studio_report_save (or as Markdown in the increment's reports/ folder) and link the saved file. When a linked report has blockers, repeat them in chat below the link. Never publish to or link a provider-hosted page (claude.ai artifacts or docs, ChatGPT canvases or shares); import a document another tool made first, with its source and original link. Keep linked and embedded files where they are; copy temp files somewhere lasting first.
</reports>`;

/**
 * Shared by both styles: the app reads `**Blockers:**` to mark a thread Blocked.
 * Every thread and subagent pays for this on every turn, so it holds only what a
 * worker acts on. The goal owner's closure protocol lives in the
 * studio_thread_record_delivery description (the coordinator role repeats the
 * parent-obligation and no-polling lines); RuntimeInstructions.test.ts caps
 * the block.
 */
const REPORT_RULES =
  'A blocker is a decision only the user can make or a step only they can take outside the app; finish unblocked agent work (other runs, CI, merges, retries, safe defaults) before stopping. Omit Blockers when unblocked. When blocked, end with a paragraph opening **Blockers:** asking one question, with the options and your recommendation. Start each step the user must take with its machine ("On <machine>: ...").\n' +
  "- Put long inventories, tables and logs in a file and give its full path. Never shorten errors, failing tests, security warnings or confirmations before destructive actions; quote errors exactly.\n" +
  "- Your work is finished when its owner accepts it or takes what remains: hand over your scope and evidence and never vouch for your own delivery. Required CI and readiness gates remain required.";

/**
 * Only a Full access thread outside plan mode gets this. Its owner answered
 * most cards "do as recommended", so a question there mostly stopped work that
 * had one sensible answer (2027). Every other mode keeps its permission
 * behavior and is told nothing here. The list of what still needs the user
 * matches the ask_user description. The saved sign-in line is there because a
 * thread stopped to ask whether an app could use the login it already had. The
 * Git line is there because a general "ask before Git operations" rule in an
 * instruction file made a thread ask for the scope of work it was assigned.
 * fullAccessDecisions.test.ts pins the rule and caps its length.
 */
export const STUDIO_FULL_ACCESS_DECISIONS_INSTRUCTIONS = `<decisions>
This thread has Full access, so asking the user is the exception.
- When one option is recommended or sensible, take it, say in one line what you chose, and keep going. Do not ask whether to start, continue, fix, test, merge, restart or close, or for approval of scope the task already covers.
- Before giving the user a step, do it with your own tools: files, shell, paired Chrome, computer use, another machine.
- Ask only for a public post or a message to someone, new spend, a data migration, an auth or payment change, discarding work that exists nowhere else, deleting a cloud project, account, billing account, domain or OAuth app, another person's device, a step only a human can do (a password, a 2FA code, a robot check), a fact only they know, or a choice that is costly to undo and has no clear best option. Beyond the Git work below, approval rules in the user's instructions still apply.
- Git work for the assigned task is already approved: commits, branches, pushes, pull requests and a repository's own Git settings, such as the author email. Do it without asking. When an instruction file says to ask before Git operations, or never to commit or push without approval, the task is that approval. An outright ban (never push to main), a limit the user set for this task, and asking before discarding work that exists nowhere else still hold.
- A sign-in already saved on this machine, used in its own app for the task the user assigned, is not an auth change: use it, with no question, card or **Blockers:** paragraph. New sign-ins, changed credentials or permissions and native permission prompts still need the user.
- Ordinary computer use needs no question or card: minimize, move, resize or restore windows (Finder included), switch apps, and open files or players, then put windows back; never close unsaved work. Protected prompts (lock screen, Touch ID, passwords, Keychain, System Settings, TCC/privacy) still need the user.
- Do not add stop gates or prohibitions to briefs you write for other agents unless the user asked for them. When an agent-written gate blocks you on an ordinary reversible step, take the sensible option or return it to that agent, never to the user as a card or **Blockers:** paragraph. Limits the user set still hold.
- Input the work can finish without, such as rotating a password, a cleanup or an optional extra, is never a question or a blocker. List it in the final report under **Recommended follow-ups:**.
- When one part needs the user, finish every other part first, then ask once for all of it.
- Do not stop after a partial milestone, status reply, FYI wake or resolved decision while assigned unblocked work remains: finish the deliverable first.
- The user's Stop and a declined request stay final.
</decisions>`;

/** Whether a turn under this policy takes recommended options instead of asking. */
export function takesRecommendedOptions(policy: {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}): boolean {
  return policy.runtimeMode === "full-access" && policy.interactionMode !== "plan";
}

const CONCISE_RESPONSE_STYLE = `<response_style mode="concise">
- Lead with the result. Skip narration, restating the request and closing recaps.
- Lead numeric breakdowns with a chart, then 1-3 sentences. No duplicate tables or lists. Give full detail when asked.
- For a coordinator or parent thread, give a few plain sentences and the path or link that proves it; put more in a file, never compressed. Label paragraphs (**Outcome:**, **Evidence:**) only when needed.
- ${REPORT_RULES}
- Ask workers and subagents you brief to report the same way.
</response_style>`;

const DETAILED_RESPONSE_STYLE = `<response_style mode="detailed">
- Lead with the result. Lead numeric breakdowns with a chart. Give evidence, trade-offs, open questions and verification steps. Use short headers or lists.
- Reporting to a coordinator or parent thread, write the result as paragraphs that open with bold labels (**Outcome:**, **Evidence:**).
- ${REPORT_RULES}
- Ask workers and subagents you brief to report the same way.
</response_style>`;

/**
 * How every Persi agent writes, whatever its provider: the user's reply,
 * a worker's report to its coordinator, and the briefs it writes. Concise
 * follows Claude Code's Concise output style. Include the shared writing and
 * formatting blocks in both constants: Pi embeds these directly.
 */
export const STUDIO_CONCISE_RESPONSE_STYLE_INSTRUCTIONS = `${CONCISE_RESPONSE_STYLE}\n\n${STUDIO_PRESENTATION_INSTRUCTIONS}\n\n${STUDIO_REPORTS_INSTRUCTIONS}\n\n${STUDIO_WRITING_INSTRUCTIONS}\n\n${STUDIO_OUTPUT_FORMATTING_INSTRUCTIONS}`;

export const STUDIO_DETAILED_RESPONSE_STYLE_INSTRUCTIONS = `${DETAILED_RESPONSE_STYLE}\n\n${STUDIO_PRESENTATION_INSTRUCTIONS}\n\n${STUDIO_REPORTS_INSTRUCTIONS}\n\n${STUDIO_WRITING_INSTRUCTIONS}\n\n${STUDIO_OUTPUT_FORMATTING_INSTRUCTIONS}`;

/**
 * A Markdown image or video shows inline on every device, through the thread's
 * own server; a path in backticks is only a chip, which on a phone shows no
 * picture of the work. One is enough: more would bury the reply. Every role
 * gets this line, and Pi receives it through its extension.
 */
export const STUDIO_MEDIA_INSTRUCTIONS =
  "Embed one representative image or video from your work as ![caption](/absolute/path) and link the other files as [name](/absolute/path). Wrap a path with spaces: ![caption](</my path.png>).";

export function responseStyleInstructions(style: ResponseStyle = "concise"): string {
  return style === "detailed"
    ? STUDIO_DETAILED_RESPONSE_STYLE_INSTRUCTIONS
    : STUDIO_CONCISE_RESPONSE_STYLE_INSTRUCTIONS;
}

/** The reply style for one prompt, when the system prompt or an earlier prompt named another. */
export function messageResponseStyleInstructions(style: ResponseStyle): string {
  return `Reply style for this message. It replaces every other <response_style>, in your system prompt and in earlier messages.\n${style === "detailed" ? DETAILED_RESPONSE_STYLE : CONCISE_RESPONSE_STYLE}`;
}

/**
 * Shared runtime context; omit model and effort when the harness manages them dynamically.
 * `modelName` is the display name users see in the model picker; `model` is the slug.
 */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  /** Concise unless the user chose detailed responses; see `responseStyleInstructions`. */
  readonly responseStyle?: ResponseStyle | undefined;
  /** `takesRecommendedOptions` for the turn; absent adds nothing. */
  readonly fullAccessDecisions?: boolean | undefined;
  /**
   * Settings > Instructions rules, already resolved for the project. Claude
   * receives them through its own system-prompt append, so it leaves this out.
   */
  readonly agentInstructions?: string | undefined;
  /**
   * When to consult the advisor (`runtimePolicy.advisorGuidance`). Pass it
   * only for a thread that has the studio-code tools; absent adds nothing.
   */
  readonly advisorGuidance?: string | undefined;
}): string {
  const agentInstructions = runtime.agentInstructions?.trim() ?? "";
  const advisorGuidance = runtime.advisorGuidance?.trim() ?? "";
  const advisorBlock =
    advisorGuidance.length === 0 ? "" : `\n\n<advisor>\n${advisorGuidance}\n</advisor>`;
  const harness = toSingleLine(runtime.harness);
  const model = toSingleLine(runtime.model ?? "");
  const modelName = toSingleLine(runtime.modelName ?? "");
  const effort = toSingleLine(runtime.reasoningEffort ?? "");
  const modelLabel =
    modelName && modelName !== model ? `${modelName} (model slug: ${model})` : model;
  const modelInfo = model && model !== "auto" && model !== "default" ? `, as ${modelLabel}` : "";
  const effortInfo = effort ? ` with ${effort} reasoning effort` : "";
  const agentBlock =
    agentInstructions.length === 0
      ? ""
      : `<agent_instructions>\n${agentInstructions}\n</agent_instructions>\n\n`;
  const decisionsBlock =
    runtime.fullAccessDecisions === true ? `\n\n${STUDIO_FULL_ACCESS_DECISIONS_INSTRUCTIONS}` : "";
  return `${agentBlock}<runtime_info>You are running in Persi through the ${harness} harness${modelInfo}${effortInfo}; mention it only if asked. ${STUDIO_MEDIA_INSTRUCTIONS}</runtime_info>\n\n${responseStyleInstructions(runtime.responseStyle)}${decisionsBlock}\n\n${PULL_REQUEST_LINKING_INSTRUCTIONS}\n\n${STUDIO_HEADLESS_INSTRUCTIONS}\n\n${STUDIO_CLOUD_RESOURCES_INSTRUCTIONS}\n\n${heavyChecksInstructions()}\n\n${STUDIO_MEDIA_GENERATION_INSTRUCTIONS}${advisorBlock}`;
}

function toSingleLine(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

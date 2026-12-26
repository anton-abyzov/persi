// @effect-diagnostics nodeBuiltinImport:off - One private stdio app-server process owns the plan sign-in.
/**
 * The signed-in Codex CLI app-server as a planner on the person's ChatGPT plan (opt-in, never the
 * default). The guards follow the recorded-memo path: the native route is verified, the account
 * must be a ChatGPT sign-in, tools, MCP servers and the shell environment are off, and every turn
 * runs on a read-only ephemeral thread that no other request has used.
 *
 * Warm threads: the first turn of a new thread waits 0.6 to 0.8 s inside Codex before the model
 * starts (t79). So a session (`openSession`) gets one thread that has already run a fixed warm-up
 * turn: constant text, no screen, no request and no personal data, on the tier its turn will use. A screen
 * turn takes that thread and uses it once; after the turn it is unsubscribed, so no screenshot or
 * request ever reaches a later request, and no thread grows. A spare is warmed in the background
 * as soon as the warm thread is taken. Warm-ups are counted, run only for an open session, at most
 * `MAX_UNUSED_WARMUPS` ahead of its requests, never while the plan limit is reached, and stop after
 * `MAX_WARM_FAILURES` failures in a row. Closing the session (or the process ending) drops every
 * thread it holds; a warm-up cut off by the close is interrupted, and a thread that starts after it
 * is unsubscribed. A closed session never opens again. `LANE_IDLE_MS` without use drops the
 * threads but keeps the session, so the next speech start warms again. A turn with no warm thread
 * ready starts a new one. Each screen turn costs one plan turn for itself and one for the spare.
 *
 * Risk checks: a session may also keep text-only threads warmed with the check's own fixed text
 * (`CodexRunOptions.check`), one at first and as many as ran at once, up to `MAX_PLAN_CHECKS`. Each
 * serves one check and is let go. A check never waits for a warm-up, never touches the open turn,
 * and its warm-ups start only while no screen is on its way out.
 *
 * Streaming: only lines that cause no input may leave before their item completes. An item that
 * started as an answer releases its complete `say` and `ink` lines (a highlight, a drawing) while
 * it streams, each one only if it parses on the frame the model saw. The first other line (a
 * press, a click, a type, a done, a handoff, prose) holds it and the rest until `item/completed`
 * names the item an answer. A start that says answer is not enough for input, since the
 * completion can still call it commentary, and the desktop runs each line as it arrives: a
 * refusal after a released command could not undo it. A completion that does not name an answer,
 * a tool attempt, an unexpected item or a broken reply after released lines still refuses the
 * turn, so nothing after them runs; what was released was only speech or ink.
 *
 * Deltas are kept only when they carry this turn's thread and turn ids and belong to an answer
 * item, never commentary. Phases that disagree, a completion with no phase, text after
 * completion, and a turn that completes with an item still open or text bound to no started item
 * all refuse the turn. Any other item (a command, a file change, a tool call) or any request from
 * the server (an approval) refuses the turn and interrupts it. So does an agent message with a
 * `delivery` (the async user-message tools the model catalog adds and no flag removes). The
 * screenshot goes in as a data URL, so nothing is written to disk, and each thread unloads as soon
 * as it is let go, so the screen never stays in the warm process. Plan limits apply; there is no spend meter.
 *
 * A reached plan limit refuses the step, and the warm-up, before a thread starts, and a step again
 * before the screen is sent. Once the plan is spent, Codex would draw on bought credits, which is
 * paid use, so a spent plan counts as reached even when credits remain. The limit is read at each
 * handshake and session open, before a step or warm-up while it is reached or unknown, and from
 * every update the app-server sends. An unknown limit that cannot be read refuses the step, a
 * reached one stays reached, and a recheck that cannot read it reports `check_failed`, never `ready`.
 *
 * t103: a turn Codex (or the capacity gate) refuses with its usage limit holds even when the next
 * read still shows room (the read said 99% while every turn was refused). The hold is bound to the
 * fullest window and lasts until that window resets, a read shows it emptier than at the refusal
 * (a redeemed reset, another account) or a later reset, a read shows the limit reached, or
 * `REFUSAL_HOLD_MS` passes when no reset time is known. Without it each step re-read 99%, sent the
 * screen again, was refused again, and the setup went back to `ready`.
 *
 * Every thread and turn names its model, the service tier (`default`; `priority` when Faster is
 * chosen and the model offers it; `ultrafast` when Ultrafast is chosen and the model offers it,
 * else `priority`, else `default`; see `resolvePlanTier`) and, when the model lists reasoning efforts, the lowest one, so
 * the person's own Codex defaults (another model, a higher effort, a tier) never apply to a screen
 * step. A model that lists no effort gets none named. A thread that reports another effort than the
 * one named is refused. Only a ChatGPT sign-in may plan: an API key or a cloud account bills per
 * use and is refused, and no paid key is ever used in its place.
 *
 * The client's tool set comes from OpenAI's model catalog, not from these flags, and a new client
 * version can change it without Persi seeing the outgoing tool list. So only a tested release
 * (`TESTED_CODEX_VERSIONS`, read from the `initialize` user agent) may plan; any other is refused,
 * and the check names the release it saw. A feature-list check cannot stand in for the measured
 * list: a tool the catalog adds needs no flag, and `experimentalFeature/list` reports
 * `unified_exec` on while `config/read` reports it off under the same arguments (0.177.3 to 0.179.0).
 *
 * Open turns (increment 2021): a screen turn that names its request runs on an isolated thread whose
 * one tool is `look`, and the model turn stays open across the request's screens
 * (`codexOpenTurn.ts`). Every step still passes the plan limit, the sign-in and the config checks
 * here. Only a client that answers `isolatedDynamicTools: true` for the thread it started gets one
 * (0.179.0 and later); an older one runs the turns described above.
 *
 * A cancel or the deadline rejects every pending request at once and is checked after each await,
 * before anything is sent: a turn cancelled while its thread starts never sends the screen, and a
 * thread that starts late is unsubscribed. A turn already started is interrupted exactly once.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";

import { parseCommandLine } from "@specweave-studio/shared/liveAgent/commandLines";
import {
  LIVE_AGENT_PLAN_TESTED_CODEX,
  PLAN_STAND_INS,
  planCodexTested,
  planModelLeftOut,
  planTierRuns,
  type LiveAgentPlanState,
  type LiveAgentPlanTier,
  type LiveAgentPlanTurn,
} from "@specweave-studio/shared/liveAgent/planStatus";
import type { LiveAgentTurnError } from "@specweave-studio/shared/liveAgent/protocol";

import { memoEnvironment } from "../../assets/recordedMemo.ts";
import { codexNativeRouteVerified } from "../../provider/CodexProvider.ts";
import { CODEX_TEXT_GENERATION_FEATURES_OFF } from "../../provider/codexLaunchArgs.ts";
import {
  codexRateLimitsToLimits,
  type CodexRateLimitSnapshot,
} from "../../provider/codexUsageLimits.ts";
import { spentModelWindow } from "../../studio/capacitySnapshot.ts";
import {
  LOOK_TOOL,
  OPEN_DEVELOPER_TEXT,
  OpenTurn,
  type OpenHost,
  type OpenKey,
} from "./codexOpenTurn.ts";
import { PLANNER_DEADLINE_MS, type PlannerCall, type PlannerEvent } from "./stream.ts";

export interface CodexTransport {
  readonly write: (line: string) => void;
  readonly close: () => void;
  /**
   * After `close`: true once the process has exited and no process it started still runs. A
   * transport without it cannot show that, so a check that needs it does not pass.
   */
  readonly gone?: () => Promise<boolean>;
}

export type CodexOpen = (handlers: {
  readonly line: (line: string) => void;
  readonly closed: () => void;
}) => CodexTransport;

const DISABLED_FEATURES = [
  "shell_tool",
  "unified_exec",
  "js_repl",
  "code_mode",
  "multi_agent",
  "multi_agent_v2",
  "image_generation",
  "plugin_hooks",
  "enable_mcp_apps",
];
/**
 * Tools and context the model catalog would otherwise add on the tested client: local image
 * reads (direct and through code mode), sleep, goals, computer, browser and in-app browser use,
 * tool suggestions and memories. `view_image` and `code_mode_host` are the two that read a local
 * file the model names and send it out.
 */
const STRICT_FEATURES = [
  "view_image",
  "code_mode_host",
  "sleep_tool",
  "goals",
  "computer_use",
  "browser_use",
  "browser_use_external",
  "in_app_browser",
  "tool_suggest",
  "memories",
  // Off by default, so a person may turn them on in config.toml for normal Codex use: the network
  // proxy and the newer MCP and apps paths. Forced off and read back as false on 0.177.3, 0.177.4,
  // 0.178.0, 0.179.0 and 0.180.0, also over a config.toml that turns all three on.
  "network_proxy",
  "codex_apps_mcp_2026_07_28",
  "mcp_2026_07_28",
  // On by default since 0.180.0: it asks the backend for remote switches at startup, so a server
  // could change a tested client. Off, no such request is made. Older tested releases have it off.
  "statsig_gates",
];
/** No analytics, no update check, no AGENTS.md from parent folders, no skills list. */
const STRICT_SETTINGS = [
  "analytics.enabled=false",
  "check_for_update_on_startup=false",
  "project_doc_max_bytes=0",
  "skills.include_instructions=false",
  "skills.bundled.enabled=false",
];
/**
 * Exact client releases whose tool set and refusals were measured offline. A release is added
 * only after the tool-call and disk checks are rerun on it; a patch of a tested release is not
 * tested by itself.
 */
export const TESTED_CODEX_VERSIONS: readonly string[] = LIVE_AGENT_PLAN_TESTED_CODEX;
const GUARDED_FEATURES = [
  ...DISABLED_FEATURES,
  ...STRICT_FEATURES,
  ...CODEX_TEXT_GENERATION_FEATURES_OFF.flatMap((arg) => {
    const match = /^features\.(\w+)=false$/.exec(arg);
    return match ? [match[1]!] : [];
  }),
];
/** Items an answer may contain. Anything else means the model tried to act. */
const ANSWER_ITEMS = new Set(["userMessage", "agentMessage", "reasoning"]);
/** Characters per token used to bound the plan's output, which the app-server cannot cap. */
const CHARS_PER_TOKEN = 4;
const HANDSHAKE_MS = 15_000;
/** How long a reply to a cancelled request is still waited for, to clean up after it. */
const LATE_REPLY_MS = PLANNER_DEADLINE_MS;

/**
 * An MCP server name Codex accepts and a `-c` dotted path can carry bare. A name with anything
 * else (a dot, a quote, `=`) could not be turned off on its own, so the voice refuses it.
 */
const MCP_SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The MCP servers a `config/read` answer lists, or null when the table is missing or a name could
 * not be turned off by `codexArgs`. Only the names are read: never a command, URL or environment.
 */
export function mcpServerNames(config: unknown): string[] | null {
  const servers = rec(rec(config)?.mcp_servers);
  if (servers === null) return null;
  const names = Object.keys(servers);
  return names.every((name) => MCP_SERVER_NAME.test(name)) ? names.sort() : null;
}

/**
 * The app-server's flags. `disabledServers` turns each named MCP server off for this process
 * only, with `-c mcp_servers.<name>.enabled=false`: on 0.177.3, `mcp_servers={}` merges into the
 * config.toml table and stops nothing, while a per-server key reads back as off and the server
 * never starts. The person's config.toml is never read or written.
 */
export const codexArgs = (disabledServers: readonly string[] = []): string[] => [
  "app-server",
  ...CODEX_TEXT_GENERATION_FEATURES_OFF,
  ...[...DISABLED_FEATURES, ...STRICT_FEATURES].flatMap((key) => ["-c", `features.${key}=false`]),
  ...STRICT_SETTINGS.flatMap((setting) => ["-c", setting]),
  "-c",
  "mcp_servers={}",
  "-c",
  'web_search="disabled"',
  "-c",
  'model_provider="openai"',
  "-c",
  'forced_login_method="chatgpt"',
  ...disabledServers
    .filter((name) => MCP_SERVER_NAME.test(name))
    .flatMap((name) => ["-c", `mcp_servers.${name}.enabled=false`]),
];

/** The processes started by `root`, at any depth, from one `ps` listing. Empty if unreadable. */
function descendantsOf(root: number): number[] {
  let listing: string;
  try {
    listing = NodeChildProcess.execFileSync("/bin/ps", ["-A", "-o", "pid=,ppid="], {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return [];
  }
  const children = new Map<number, number[]>();
  for (const row of listing.split("\n")) {
    const [pid, ppid] = row.trim().split(/\s+/).map(Number);
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid)) continue;
    children.set(ppid!, [...(children.get(ppid!) ?? []), pid!]);
  }
  const found: number[] = [];
  const queue = [root];
  while (queue.length > 0 && found.length < 256) {
    for (const child of children.get(queue.shift()!) ?? []) {
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

/**
 * Freezes `root` and every process it started, at any depth, and returns the ones it started. A
 * stopped process starts nothing more, so the listing is taken again until it holds no new process:
 * a child started while the first listing ran is found by the next one, while its parent still
 * holds it. Bounded, like `descendantsOf`.
 */
function freezeTree(root: number): number[] {
  const stop = (pid: number) => {
    try {
      process.kill(pid, "SIGSTOP");
    } catch {}
  };
  stop(root);
  const frozen = new Set<number>();
  for (let round = 0; round < 8; round += 1) {
    const fresh = descendantsOf(root).filter((pid) => !frozen.has(pid));
    if (fresh.length === 0) break;
    for (const pid of fresh) {
      frozen.add(pid);
      stop(pid);
    }
  }
  return [...frozen];
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * The real app-server: filtered environment, no stderr, killed on close. `disabledServers` goes
 * to `codexArgs`. With `reap` (ChatGPT voice), every process it started is killed with it, and
 * `gone` can show that none still runs; the planner closes as before.
 */
export function spawnCodex(
  binary: string,
  cwd: string,
  homePath?: string,
  disabledServers: readonly string[] = [],
  options: { readonly reap?: boolean } = {},
): CodexOpen {
  return (handlers) => {
    const child = NodeChildProcess.spawn(binary, codexArgs(disabledServers), {
      cwd,
      env: memoEnvironment(process.env, homePath),
      stdio: ["pipe", "pipe", "ignore"],
    });
    const lines = NodeReadline.createInterface({ input: child.stdout });
    let open = true;
    let started: number[] = [];
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      child.once("exit", () => resolve());
      child.once("error", () => resolve());
    });
    const close = () => {
      if (!open) return;
      open = false;
      lines.close();
      // Its own children go with it: none of them may outlive the process Persi started.
      // A process that already ended left its children to launchd: its PID may name another now.
      const running = child.exitCode === null && child.signalCode === null;
      started =
        options.reap === true && running && child.pid !== undefined ? freezeTree(child.pid) : [];
      child.kill("SIGKILL");
      for (const pid of started) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      handlers.closed();
    };
    lines.on("line", (line) => handlers.line(line));
    child.on("error", close);
    child.on("exit", close);
    child.stdin.on("error", close);
    return {
      write: (line) => {
        if (open) child.stdin.write(line);
      },
      close,
      gone: async () => {
        if (open || options.reap !== true) return false;
        const pause = (ms: number) =>
          // @effect-diagnostics-next-line globalTimers:off - a plain transport; bounded waits.
          new Promise<void>((resolve) => setTimeout(resolve, ms).unref());
        const waited = await Promise.race([
          exited.then(() => true),
          pause(2_000).then(() => false),
        ]);
        if (!waited) return false;
        // A process just sent SIGKILL can still answer for a moment: it has about 1 s to go.
        for (let round = 0; round < 20; round += 1) {
          if (started.every((pid) => !alive(pid))) return true;
          await pause(50);
        }
        return false;
      },
    };
  };
}

class CodexRefused extends Error {
  readonly code: LiveAgentTurnError;
  /** What the plan check reports for this refusal. */
  readonly plan: LiveAgentPlanState;
  /** The app-server's own error, when it answered with one. */
  readonly rpc: Rec | null;
  constructor(
    code: LiveAgentTurnError,
    plan: LiveAgentPlanState = "check_failed",
    rpc: Rec | null = null,
  ) {
    super(code);
    this.code = code;
    this.plan = plan;
    this.rpc = rpc;
  }
}

/**
 * Whether an error reply to an isolated `thread/start` proves that the client does not know the
 * fields: invalid params, or an invalid request that names an unknown field or the isolation. Any
 * other error (an internal one, an overload) may pass, so it proves nothing.
 */
function isolationUnsupported(error: Rec | null): boolean {
  if (error?.code === -32602) return true;
  return (
    error?.code === -32600 &&
    typeof error.message === "string" &&
    /unknown (field|variant)|invalid type|isolatedDynamicTools|dynamicTools|experimentalApi/i.test(
      error.message,
    )
  );
}

/** Reasoning efforts from lowest to highest. A model is always asked for its lowest one. */
const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh"];

/**
 * The fixed warm-up turn. It names no screen, no request and nothing about the person; its answer
 * is read only to see that the turn completed, and never forwarded. It holds no command verb (no
 * `done`, `say` or input), so the history a screen turn starts from never shows one being asked
 * for or given.
 */
export const WARMUP_TEXT = "Connection check. Reply with the single word: ready";
/** The tier Codex is asked for on a turn. `default` is standard speed. */
const STANDARD_TIER = "default";
const PRIORITY_TIER = "priority";
const ULTRAFAST_TIER = "ultrafast";
/** Warm-ups a session may run ahead of its requests: the first warm thread and one spare. */
export const MAX_UNUSED_WARMUPS = 2;
/**
 * Calls to one model in a minute after which nothing is warmed for it. A warm-up saves about 0.7 s
 * but counts against OpenAI's limit like any other call, and a refused call costs far more. Tiny
 * calls refused after (December 26, 2026): Terra 5, Astra 8, Sol about 20.
 */
const WARM_CALLS_A_MINUTE = 8;
const MINUTE_MS = 60_000;
/** Warm-ups that fail in a row before a session stops warming. */
export const MAX_WARM_FAILURES = 2;
/** A session not used for this long drops its threads, like an idle grant. */
export const LANE_IDLE_MS = 10 * 60_000;
/** How long a refused turn holds the limit as reached when no reset time is known. */
export const REFUSAL_HOLD_MS = 15 * 60_000;
/**
 * How long a refused turn holds a limit the reading no longer calls reached, on a plan with no
 * credits to spend: then one real request goes out, and its answer counts.
 */
export const REFUSAL_RETRY_MS = 60_000;
/**
 * How long a model OpenAI answers "too many requests" for is not asked: the first time, the next
 * and from then on. The limit counts by the minute, and each try costs the request about a second.
 */
const BUSY_MODEL_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
/** After this long without a refusal the next one is a first one again. */
const BUSY_MEMORY_MS = 30 * 60_000;
/** How long a passed `stillServes` stands for the sign-in and the limit reading. */
export const STILL_SERVED_MS = 60_000;
/** How old a complete reading may be to answer for the fields a sparse update leaves out. */
export const LIMIT_READING_FRESH_MS = 60_000;
/** Risk checks of one session that may run at once, and the warm threads kept for them at most. */
export const MAX_PLAN_CHECKS = 3;
/** Threads let go that are remembered, so a late request from one refuses only itself. */
const MAX_LET_GO = 256;
/** Closed sessions remembered, so a late open for one of them is refused. */
const MAX_ENDED_SESSIONS = 64;

/**
 * A plan limit as the app-server reports it. Only the reached flag and reset time are kept. When
 * the limit is not reached the reset time is the fullest window's, so a refused turn knows how
 * long to hold; the setup shows it only for a reached limit.
 */
export interface CodexPlanLimit {
  readonly reached: boolean;
  readonly resetsAtMs: number | null;
}

/** One image model the plan offers, as `model/list` lists it. */
export interface CodexPlanModel {
  readonly id: string;
  readonly label: string;
  /** The lowest effort it lists; null when it takes none. */
  readonly effort: string | null;
  /** Whether it offers the priority tier. */
  readonly priority: boolean;
  /** Whether it offers the ultrafast tier. */
  readonly ultrafast: boolean;
}

/**
 * The service tier sent for a chosen tier on a model, and the tier that then runs. Ultrafast steps
 * down to priority, then default, on a model without it; Faster steps down to default. Used by
 * both the turn and its header, so the header always names what ran.
 */
export function resolvePlanTier(
  chosen: LiveAgentPlanTier | undefined,
  model: Pick<CodexPlanModel, "priority" | "ultrafast">,
): {
  readonly wire: typeof STANDARD_TIER | typeof PRIORITY_TIER | typeof ULTRAFAST_TIER;
  readonly ran: LiveAgentPlanTier;
} {
  const ran = planTierRuns(chosen ?? "standard", {
    faster: model.priority,
    ultrafast: model.ultrafast,
  });
  const wire = {
    standard: STANDARD_TIER,
    faster: PRIORITY_TIER,
    ultrafast: ULTRAFAST_TIER,
  } as const;
  return { wire: wire[ran], ran };
}

/** The plan check: never a credential, an email or a plan name, only what the setup shows. */
export interface CodexPlanCheck {
  readonly state: LiveAgentPlanState;
  readonly version: string | null;
  readonly effort: string | null;
  /** The image models the plan offers now, left-out models removed. Empty when not reached. */
  readonly models: readonly CodexPlanModel[];
}

/** How a session's screen turn may use its warm thread. */
export interface CodexRunOptions {
  /** The open session whose warm thread a screen turn takes. */
  readonly session?: string;
  readonly tier?: LiveAgentPlanTier;
  /** A deeper answer than a screen step: this effort when the model lists it, else its lowest. */
  readonly effort?: "medium" | "high";
  /** A text-only risk check of `session`: it may take a thread warmed for checks. */
  readonly check?: boolean;
  /** The frame the model sees: lines that parse on it may be released while they stream. */
  readonly lines?: {
    readonly width: number;
    readonly height: number;
    readonly elements: readonly number[];
    readonly grid: boolean;
  };
  /**
   * Told whether the turn ran on a warm thread, and on which model, once its thread is known. Told
   * again when another model stands in: the last one ran.
   */
  readonly onThread?: (
    warm: boolean,
    open: "started" | "continued" | undefined,
    model: string,
  ) => void;
  /**
   * The request this screen belongs to: its turns share one open model turn (`codexOpenTurn.ts`)
   * when the client can isolate it. Needs `session`, `lines` and a picture.
   */
  readonly open?: {
    readonly request: string;
    /** The base instructions of an open thread. */
    readonly system: string;
    /** The context of a later screen of the same thread. */
    readonly lookContext: string;
  };
}

/** What a session warms for. */
export interface CodexSessionOptions {
  /** The saved speed: a warm-up runs at the tier its turn will. */
  readonly tier?: LiveAgentPlanTier;
  /** The open-turn instructions, when the session's requests stay in one turn. */
  readonly openSystem?: string;
  /** The risk check's instructions, when the plan answers the session's checks. */
  readonly checkSystem?: string;
}

/** Counters for tests and the measure lane. Nothing in them names a thread or a screen. */
export interface CodexPlanStats {
  processes: number;
  warmupsStarted: number;
  warmupsReady: number;
  warmupsFailed: number;
  warmTurns: number;
  freshTurns: number;
  /** Requests started on an open turn, and later screens answered in one. */
  openTurns: number;
  openLooks: number;
  /** Screens that ran the other way because one isolated thread did not start. */
  openFallbacks: number;
  /** Calls sent to another model of the plan while OpenAI held the chosen one back. */
  standIns: number;
  /** Risk checks on a warmed thread, and on a new one. */
  warmChecks: number;
  freshChecks: number;
  /** Input and output tokens the warm-ups reported, summed: what warming costs the plan. */
  warmupInputTokens: number;
  warmupOutputTokens: number;
}

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : null;

interface Sink {
  readonly push: (event: PlannerEvent) => void;
  readonly notify: (method: string, params: Rec) => void;
  readonly refuse: () => void;
  /** A `look` call this thread takes; false refuses it and the turn. Absent: every call. */
  readonly toolCall?: (id: unknown, params: Rec) => boolean;
}

/** A turn Codex refused with its usage limit, while it still holds. */
interface LimitRefusal {
  windowResetMs: number | null;
  usedPercent: number | null;
  readonly atMs: number;
  /** One real request is asking again; no other passes until it is answered. */
  retrying: boolean;
}

/** One open session's warm threads, of one kind. */
interface Lane {
  readonly session: string;
  /** The model the session was opened for. */
  readonly chosen: string;
  /** The model its threads run on: another one only while it stands in (`follow`). */
  model: string;
  readonly system: string;
  /** Warms isolated threads for open turns; otherwise threads for one screen each. */
  readonly open: boolean;
  /** Holds threads for risk checks, never for a screen. */
  readonly check: boolean;
  tier: LiveAgentPlanTier | undefined;
  /** A warmed thread no request has used. */
  ready: string | null;
  warming: { readonly abort: AbortController; readonly done: Promise<void> } | null;
  warmups: number;
  requests: number;
  failures: number;
  closed: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

/** One open session's threads for risk checks: a lane for each check seen running at once. */
interface CheckPool {
  readonly chosen: string;
  readonly system: string;
  readonly lanes: Lane[];
  running: number;
  closed: boolean;
}

/**
 * One warm app-server shared by every turn of this server. The handshake (native route, account,
 * features) runs once per process; each model's image support is checked once.
 */
export class CodexPlanClient {
  private transport: CodexTransport | null = null;
  private ready: Promise<void> | null = null;
  private nextId = 10;
  private readonly pending = new Map<number, (message: Rec) => void>();
  private readonly sinks = new Map<string, Sink>();
  /** Each checked model by id. */
  private readonly models = new Map<string, CodexPlanModel>();
  /** The efforts each listed model takes. */
  private readonly efforts = new Map<string, ReadonlySet<unknown>>();
  /** Models a check or a turn found missing since the last list. */
  private readonly missing = new Set<string>();
  /** Models OpenAI answers "too many requests" for, and until when they are not asked. */
  private readonly busy = new Map<string, { untilMs: number; strikes: number }>();
  /** A session's warm threads for one screen each, by session. */
  private readonly lanes = new Map<string, Lane>();
  /** A session's warm isolated threads, by session. */
  private readonly openLanes = new Map<string, Lane>();
  /** A session's warm threads for risk checks, by session. */
  private readonly checks = new Map<string, CheckPool>();
  /** Screens not sent yet: no thread is warmed for a check beside one. */
  private starting = 0;
  /** Threads of this process let go, newest last. */
  private readonly letGo = new Set<string>();
  /** The one open turn of a session. */
  private readonly opens = new Map<string, OpenTurn>();
  /** This process started no isolated thread when asked: it is not asked again. */
  private noIsolation = false;
  /** Sessions that closed, newest last: a late open for one of them starts nothing. */
  private readonly ended = new Set<string>();
  /** The client version from the last handshake. */
  private version: string | null = null;
  /**
   * The release the latest handshake read, kept after its process closes: a handshake that refuses
   * closes the process (which clears `version`) before the check reports, and the check still
   * names the release it refused.
   */
  private seenVersion: string | null = null;
  /** The last limit the app-server reported, by a read or an update. Null: not known. */
  private limit: CodexPlanLimit | null = null;
  /**
   * A turn Codex refused with its usage limit: the window reset the last read named (null until
   * one is known) and when the refusal came. It outlives a process, since the plan is the same.
   */
  private refusal: LimitRefusal | null = null;
  /**
   * The last complete limit reading, with the updates since merged in, when it was read, and
   * whether a window was full then: only such a reading says what a full window still allows.
   */
  private reading: {
    value: Rec;
    readonly atMs: number;
    readonly full: readonly FullWindow[];
  } | null = null;
  /** A window filled up that no complete reading has shown full: the limit is unknown until one. */
  private unread = false;
  /** The fullest window's used percent from the last reading. Null: not known. */
  private usage: number | null = null;
  private readonly now: () => number;
  /** Whether the rules allow another model of the plan to stand in now. Asked on every use. */
  private readonly allowed: (model: string) => boolean;
  /** When each model's turns of the last minute were sent. */
  private readonly calls = new Map<string, number[]>();
  /** When `stillServes` last passed in full on this process. Null: not since a refusal. */
  private servedAtMs: number | null = null;
  /** The running process passed its whole handshake: the native route and a ChatGPT sign-in. */
  private verified = false;
  /** Steps inside `run`, from entry to exit, so a recheck never restarts under one. */
  private active = 0;
  private servers: Rec = {};
  private readonly open: CodexOpen;
  private readonly cwd: string;
  readonly stats: CodexPlanStats = {
    processes: 0,
    warmupsStarted: 0,
    warmupsReady: 0,
    warmupsFailed: 0,
    warmTurns: 0,
    freshTurns: 0,
    openTurns: 0,
    openLooks: 0,
    openFallbacks: 0,
    standIns: 0,
    warmChecks: 0,
    freshChecks: 0,
    warmupInputTokens: 0,
    warmupOutputTokens: 0,
  };

  /** Without `allowed` no other model ever stands in. */
  constructor(
    open: CodexOpen,
    cwd: string,
    // @effect-diagnostics-next-line globalDate:off - a plain class; tests pass their own clock.
    now: () => number = () => Date.now(),
    allowed: (model: string) => boolean = () => false,
  ) {
    this.open = open;
    this.cwd = cwd;
    this.now = now;
    this.allowed = allowed;
  }

  close(): void {
    for (const session of new Set([
      ...this.lanes.keys(),
      ...this.openLanes.keys(),
      ...this.opens.keys(),
      ...this.checks.keys(),
    ]))
      this.closeSession(session);
    this.transport?.close();
  }

  /** Ends the process now, so the next request starts a new one with a new handshake. */
  private restart(): void {
    const transport = this.transport;
    if (transport === null) return;
    transport.close();
    // A transport that does not report its own close is let go here.
    if (this.transport === transport) this.onClosed();
    this.forgetLimit();
    this.version = null;
  }

  /**
   * A new process may be another account, so its limit is read again. A reached limit stays until
   * that read succeeds: a recheck or a crash during an outage never lifts it.
   */
  private forgetLimit(): void {
    if (this.limit?.reached !== true) this.limit = null;
    this.reading = null;
    this.unread = false;
  }

  /** The last plan limit seen; a recheck reads it again. */
  lastLimit(): CodexPlanLimit | null {
    return this.limit;
  }

  /** Whether a process that passed the handshake is running. */
  get serving(): boolean {
    return this.verified && this.transport !== null;
  }

  /**
   * Whether the running process may go on when a status check beside it only ran out of time: its
   * account and route are read again, and so is the limit. A sign-out or an API key ends it. A
   * pass stands for `STILL_SERVED_MS`; the route, a local read, is read every time.
   */
  async stillServes(signal: AbortSignal): Promise<boolean> {
    if (!this.serving) return false;
    const lately = this.servedLately;
    try {
      if (!lately) await this.accountHeld(signal);
      const read = await this.request(
        "config/read",
        { cwd: this.cwd, includeLayers: false },
        signal,
      );
      const config = rec(read.config);
      if (config === null || !codexNativeRouteVerified(config as never)) {
        this.forgetServed();
        return false;
      }
      if (lately) return this.serving;
      if (!(await this.readLimit(signal)) || !this.serving) return false;
      this.servedAtMs = this.now();
      return true;
    } catch {
      return false;
    }
  }

  /** Whether a pass of `stillServes` still stands. */
  get servedLately(): boolean {
    return this.servedAtMs !== null && this.now() - this.servedAtMs < STILL_SERVED_MS;
  }

  /** Codex or the capacity gate refused outright: an earlier pass proves nothing more. */
  forgetServed(): void {
    this.servedAtMs = null;
  }

  /** Whether a check or a turn found this model gone from the plan since it was last listed. */
  modelMissing(model: string): boolean {
    return this.missing.has(model);
  }

  /**
   * The model, effort and tier a turn on this model runs on, once the model is checked. A chosen
   * tier the model lacks steps down (`resolvePlanTier`) and the tier that runs is named.
   */
  turnFacts(model: string, tier: LiveAgentPlanTier): LiveAgentPlanTurn | null {
    const info = this.models.get(model);
    if (info === undefined) return null;
    return {
      model,
      effort: info.effort,
      tier: resolvePlanTier(tier, info).ran,
    };
  }

  /**
   * The turn facts once the model is checked. Joins a handshake already under way but never starts
   * one, so a turn on a broken Codex connects once (in `run`), not twice. Nothing is sent about the
   * screen.
   */
  async prepareModel(model: string, tier: LiveAgentPlanTier, signal: AbortSignal) {
    const known = this.turnFacts(model, tier);
    if (known !== null || this.ready === null || this.missing.has(model)) return known;
    await this.connect(signal);
    await this.modelReady(model, signal);
    return this.turnFacts(model, tier);
  }

  /**
   * Ask Persi opened on the plan: start Codex, check the model and warm one thread for this
   * session. Nothing about the screen is sent. A failure changes nothing: the step reports it.
   */
  openSession(
    session: string,
    model: string,
    system: string,
    options: CodexSessionOptions = {},
  ): Promise<void> {
    // The session ended before this open ran (an end, a revoke, a new start): nothing is warmed.
    if (this.ended.has(session)) return Promise.resolve();
    const { openSystem, checkSystem, tier } = options;
    const signal = AbortSignal.timeout(PLANNER_DEADLINE_MS);
    const opened = this.laneFor(session, model, openSystem ?? system, openSystem !== undefined);
    opened.tier = tier;
    return this.connect(signal)
      .then(() => this.modelReady(model, signal))
      .then(() => this.readLimit(signal))
      .then(() => this.refill(opened))
      .then(async () => {
        // A client that cannot isolate a thread warms the kind its turns will use.
        if (!opened.open) return;
        await opened.warming?.done;
        if (!this.noIsolation || this.ended.has(session)) return;
        const closed = this.laneFor(session, model, system, false);
        closed.tier = tier;
        this.refill(closed);
      })
      .then(async () => {
        // The first check's thread comes after the first screen's.
        if (checkSystem === undefined) return;
        await Promise.all(this.lanesOf(session).map((lane) => lane.warming?.done));
        const pool = this.checkPool(session, model, checkSystem);
        for (const lane of pool?.lanes ?? []) {
          lane.tier = tier;
          this.refill(lane);
        }
      })
      .then(
        () => undefined,
        () => undefined,
      );
  }

  /** The session's lane of this kind, made when there is none for this model and text. */
  private laneFor(session: string, chosen: string, system: string, open: boolean): Lane {
    const lanes = open ? this.openLanes : this.lanes;
    const existing = lanes.get(session);
    if (existing !== undefined && existing.chosen === chosen && existing.system === system) {
      this.touch(existing);
      return existing;
    }
    if (existing !== undefined) this.endLane(existing);
    const lane = this.newLane(session, chosen, system, open, false);
    lanes.set(session, lane);
    return lane;
  }

  private newLane(
    session: string,
    chosen: string,
    system: string,
    open: boolean,
    check: boolean,
  ): Lane {
    const lane: Lane = {
      session,
      chosen,
      model: this.answering(chosen),
      system,
      open,
      check,
      tier: undefined,
      ready: null,
      warming: null,
      warmups: 0,
      requests: 0,
      failures: 0,
      closed: false,
      timer: null,
    };
    this.touch(lane);
    return lane;
  }

  /** The session's threads for checks with this text. Undefined: the session is not open. */
  private checkPool(session: string, chosen: string, system: string): CheckPool | undefined {
    if (
      this.ended.has(session) ||
      !(this.lanes.has(session) || this.openLanes.has(session) || this.checks.has(session))
    )
      return undefined;
    const existing = this.checks.get(session);
    if (existing?.chosen === chosen && existing.system === system) return existing;
    this.endChecks(session);
    const lanes = [this.newLane(session, chosen, system, false, true)];
    const pool: CheckPool = { chosen, system, lanes, running: 0, closed: false };
    this.checks.set(session, pool);
    return pool;
  }

  /**
   * A lane with a thread of this model ready, else one more while more checks run at once than it
   * has lanes.
   */
  private checkLane(session: string, pool: CheckPool, model: string): Lane {
    const ready = pool.lanes.find((lane) => lane.ready !== null && lane.model === model);
    if (ready !== undefined) return ready;
    if (pool.lanes.length < Math.min(pool.running, MAX_PLAN_CHECKS))
      pool.lanes.push(this.newLane(session, pool.chosen, pool.system, false, true));
    return pool.lanes.at(-1)!;
  }

  private endChecks(session: string): void {
    const pool = this.checks.get(session);
    if (pool === undefined) return;
    this.checks.delete(session);
    pool.closed = true;
    for (const lane of pool.lanes) this.endLane(lane);
  }

  /** A screen is on its way out until the returned call: check warm-ups wait for it. */
  private screenStarts(): () => void {
    this.starting += 1;
    let over = false;
    return () => {
      if (over) return;
      over = true;
      this.starting -= 1;
      // A lane its idle limit emptied stays empty until a check or speech asks for it.
      for (const pool of this.checks.values())
        for (const lane of pool.lanes) if (lane.timer !== null) this.refill(lane);
    };
  }

  /** The session's lanes: the one for open turns first, unless the client cannot run them. */
  private lanesOf(session: string): Lane[] {
    const open = this.noIsolation ? undefined : this.openLanes.get(session);
    return [open, this.lanes.get(session)].filter((lane): lane is Lane => lane !== undefined);
  }

  private allLanes(): Lane[] {
    return [
      ...this.openLanes.values(),
      ...this.lanes.values(),
      ...[...this.checks.values()].flatMap((pool) => pool.lanes),
    ];
  }

  /**
   * Speech started: make sure the session has a warm thread or one on its way. A session that is
   * not open, or that stopped warming, answers `off`; nothing is started for it.
   */
  prepare(session: string): "ready" | "warming" | "off" {
    let state: "ready" | "warming" | "off" = "off";
    for (const lane of this.lanesOf(session)) {
      if (lane.closed) continue;
      this.touch(lane);
      this.refill(lane);
      if (lane.ready !== null) state = "ready";
      else if (lane.warming !== null && state === "off") state = "warming";
    }
    for (const lane of this.checks.get(session)?.lanes ?? []) {
      this.touch(lane);
      this.refill(lane);
    }
    return state;
  }

  /** Resolves when the session's current warm-ups settle. For tests and the measure lane. */
  async warmSettled(session: string): Promise<void> {
    const lanes = [...this.lanesOf(session), ...(this.checks.get(session)?.lanes ?? [])];
    await Promise.all(lanes.map((lane) => lane.warming?.done));
  }

  /** The warm threads the session holds for risk checks. */
  checksReady(session: string): number {
    return (this.checks.get(session)?.lanes ?? []).filter((lane) => lane.ready !== null).length;
  }

  /** Whether the session holds a warm thread no request has used. */
  warmReady(session: string): boolean {
    return this.lanesOf(session).some((lane) => lane.ready !== null);
  }

  /** Whether a request of this session has a `look` waiting for the next screen. */
  lookWaits(session: string): boolean {
    return this.opens.get(session)?.waiting === true;
  }

  /** The session ended: its open turn and warm-ups stop and every thread it holds is let go. */
  closeSession(session: string): void {
    this.ended.delete(session);
    this.ended.add(session);
    if (this.ended.size > MAX_ENDED_SESSIONS) this.ended.delete(this.ended.values().next().value!);
    this.opens.get(session)?.close();
    for (const lane of [this.openLanes.get(session), this.lanes.get(session)])
      if (lane !== undefined) this.endLane(lane);
    this.endChecks(session);
  }

  private endLane(lane: Lane): void {
    const lanes = lane.open ? this.openLanes : this.lanes;
    if (lanes.get(lane.session) === lane) lanes.delete(lane.session);
    lane.closed = true;
    if (lane.timer !== null) clearTimeout(lane.timer);
    lane.timer = null;
    lane.warming?.abort.abort();
    if (lane.ready !== null) this.drop(lane.ready);
    lane.ready = null;
  }

  private touch(lane: Lane): void {
    if (lane.timer !== null) clearTimeout(lane.timer);
    // @effect-diagnostics-next-line globalTimers:off - a plain class; the timer ends with the session.
    const timer = setTimeout(() => this.idle(lane), LANE_IDLE_MS);
    (timer as { unref?: () => void }).unref?.();
    lane.timer = timer;
  }

  /**
   * Unused for `LANE_IDLE_MS`: the threads go, the session stays open, so the next speech start or
   * turn warms again while the grant lives.
   */
  private idle(lane: Lane): void {
    if (lane.timer !== null) clearTimeout(lane.timer);
    lane.timer = null;
    lane.warming?.abort.abort();
    lane.warming = null;
    if (lane.ready !== null) this.drop(lane.ready);
    lane.ready = null;
  }

  private drop(thread: string): void {
    this.sinks.delete(thread);
    this.letGo.add(thread);
    if (this.letGo.size > MAX_LET_GO) this.letGo.delete(this.letGo.values().next().value!);
    if (this.transport !== null)
      this.request("thread/unsubscribe", { threadId: thread }).catch(() => undefined);
  }

  /** Whether this model may answer for another now: tested, on the plan, free, unspent, allowed. */
  private standsIn(model: string): boolean {
    return (
      PLAN_STAND_INS.includes(model) &&
      this.models.has(model) &&
      !this.isBusy(model) &&
      !this.spent(model) &&
      this.allowed(model)
    );
  }

  /**
   * Whether the model's own limit is used up in the latest reading, by the rule the capacity gate
   * applies to a chosen model. Going on would draw on bought credits. An unknown limit is no denial.
   */
  spent(model: string): boolean {
    if (this.reading === null) return false;
    return spentModelWindow(modelLimits(this.reading.value), this.now(), model) !== undefined;
  }

  private isBusy(model: string): boolean {
    return (this.busy.get(model)?.untilMs ?? 0) > this.now();
  }

  /**
   * The model that answers now: the chosen one, or one that stands in while it is held back. With
   * none allowed it stays the chosen one, and Codex waits and asks again by itself. A request whose
   * open turn runs on a stand-in goes on there, also once the chosen model is free again.
   */
  answering(model: string, session?: string, request?: string): string {
    const held = session === undefined ? undefined : this.opens.get(session)?.key;
    if (held !== undefined && held.request === request && this.standsIn(held.model))
      return held.model;
    if (!this.isBusy(model)) return model;
    return PLAN_STAND_INS.find((id) => this.standsIn(id)) ?? model;
  }

  /**
   * OpenAI limits requests per minute for each model. Codex then waits up to a minute without a
   * word, so a request would look dead (measured December 26, 2026: 48, 39 and 30 s). True when
   * another model of the same plan can answer instead: the caller ends its turn at once.
   */
  private heldBack(error: unknown, model: string): boolean {
    if (!tooManyRequests(error)) return false;
    const now = this.now();
    const last = this.busy.get(model);
    // Turns sent before the first refusal came back are the same refusal.
    if (last === undefined || last.untilMs <= now) {
      const recent = last !== undefined && now - last.untilMs < BUSY_MEMORY_MS;
      const strikes = recent ? last.strikes + 1 : 1;
      const hold = BUSY_MODEL_MS[Math.min(strikes, BUSY_MODEL_MS.length) - 1]!;
      this.busy.set(model, { untilMs: now + hold, strikes });
    }
    return this.answering(model) !== model;
  }

  /** Puts a lane on the model that answers now. A thread of another model is let go. */
  private follow(lane: Lane): void {
    const model = this.answering(lane.chosen);
    if (model === lane.model) return;
    lane.warming?.abort.abort();
    lane.warming = null;
    if (lane.ready !== null) this.drop(lane.ready);
    lane.ready = null;
    lane.failures = 0;
    lane.model = model;
  }

  /** Turns sent to this model in the last minute, warm-ups included. */
  private callsLately(model: string): number {
    const since = this.now() - MINUTE_MS;
    const recent = (this.calls.get(model) ?? []).filter((at) => at > since);
    this.calls.set(model, recent);
    return recent.length;
  }

  /** Starts one warm-up when the session has none ready or on its way, within the caps. */
  private refill(lane: Lane): void {
    if (lane.closed) return;
    this.follow(lane);
    if (lane.ready !== null || lane.warming !== null) return;
    if (lane.failures >= MAX_WARM_FAILURES) return;
    if (lane.warmups >= lane.requests + MAX_UNUSED_WARMUPS) return;
    if (this.limit?.reached === true) return;
    if (this.callsLately(lane.model) >= WARM_CALLS_A_MINUTE) return;
    if (lane.open && this.noIsolation) return;
    if (lane.check && this.starting > 0) return;
    const abort = new AbortController();
    const done = this.warmThread(lane, abort.signal).then(
      (thread) => {
        if (lane.warming?.abort === abort) lane.warming = null;
        if (lane.closed || abort.signal.aborted || lane.ready !== null) return this.drop(thread);
        lane.failures = 0;
        lane.ready = thread;
        this.stats.warmupsReady += 1;
      },
      (cause: unknown) => {
        if (lane.warming?.abort === abort) lane.warming = null;
        // A plan limit is no failure of the warm-up: warming starts again once it resets.
        const limited = cause instanceof CodexRefused && cause.plan === "limit_reached";
        // Held back: the same warm-up starts again on the model that answers now.
        if (!abort.signal.aborted && !lane.closed && this.answering(lane.chosen) !== lane.model) {
          this.refill(lane);
          return lane.warming?.done;
        }
        if (!abort.signal.aborted && !limited && !(lane.open && this.noIsolation)) {
          lane.failures += 1;
          this.stats.warmupsFailed += 1;
        }
      },
    );
    lane.warming = { abort, done };
  }

  /** A new thread for this session that has run the warm-up turn, or a rejection. */
  private async warmThread(lane: Lane, cancel: AbortSignal): Promise<string> {
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(PLANNER_DEADLINE_MS)]);
    const { model } = lane;
    await this.connect(signal);
    if (signal.aborted) throw new CodexRefused("provider_unavailable");
    const info = await this.modelReady(model, signal);
    if (signal.aborted) throw new CodexRefused("provider_unavailable");
    // A warm-up is a plan turn too: never on a spent plan, so never on bought credits.
    await this.admitLimit(signal, model, model === lane.chosen ? null : model);
    if (signal.aborted) throw new CodexRefused("provider_unavailable");
    const thread = await this.startThread(model, lane.system, info.effort, signal, lane.open);
    if (thread === null) throw new CodexRefused("provider_unavailable");
    let turnId: string | null = null;
    let interrupted = false;
    const interrupt = () => {
      if (interrupted || turnId === null || this.transport === null) return;
      interrupted = true;
      this.request("turn/interrupt", { threadId: thread, turnId }).catch(() => undefined);
    };
    let settle: { resolve: () => void; reject: (cause: unknown) => void } | null = null;
    const finished = new Promise<void>((resolve, reject) => (settle = { resolve, reject }));
    finished.catch(() => undefined);
    const fail = (code: LiveAgentTurnError = "provider_bad_output") => {
      interrupt();
      settle?.reject(new CodexRefused(code));
    };
    let beforeTurn: [string, Rec][] | null = [];
    /** The last usage the warm-up reported, added to the stats once it completes. */
    let usage: [number, number] | null = null;
    const notify = (method: string, params: Rec) => {
      if (beforeTurn !== null) {
        beforeTurn.push([method, params]);
        return;
      }
      if (typeof params.turnId === "string" && params.turnId !== turnId) return;
      if (method === "thread/tokenUsage/updated") {
        const last = rec(rec(params.tokenUsage)?.last);
        if (Number.isSafeInteger(last?.inputTokens) && Number.isSafeInteger(last?.outputTokens))
          usage = [last!.inputTokens as number, last!.outputTokens as number];
        return;
      }
      if (method === "item/started" || method === "item/completed") {
        const item = rec(params.item);
        if (item === null || typeof item.type !== "string" || !ANSWER_ITEMS.has(item.type))
          return fail();
        if (item.type === "agentMessage" && item.delivery !== undefined && item.delivery !== null)
          return fail();
        return;
      }
      if (method === "turn/completed") {
        const turn = rec(params.turn);
        if (turn?.id !== turnId) return;
        if (usage !== null) {
          this.stats.warmupInputTokens += usage[0];
          this.stats.warmupOutputTokens += usage[1];
          usage = null;
        }
        if (turn?.status === "completed") settle?.resolve();
        else fail(this.failureCode(turn?.error));
        return;
      }
      if (method !== "error") return;
      if (this.heldBack(params.error, info.id)) fail("provider_rate_limited");
      // Codex asks the service again by itself: the warm-up goes on.
      else if (params.willRetry !== true) fail(this.failureCode(params.error));
    };
    this.sinks.set(thread, {
      push: (event) => {
        if (event.type === "end") fail("provider_unavailable");
      },
      refuse: () => fail(),
      notify,
    });
    const onAbort = () => fail("provider_unavailable");
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      if (this.limit === null) await this.readLimit(signal);
      if (signal.aborted) throw new CodexRefused("provider_unavailable");
      this.checkSend(model, null);
      lane.warmups += 1;
      this.stats.warmupsStarted += 1;
      const started = await this.request(
        "turn/start",
        {
          threadId: thread,
          model,
          ...(info.effort === null ? {} : { effort: info.effort }),
          // The tier its turn will run on, so both reach the same capacity.
          serviceTierForTurn: resolvePlanTier(lane.tier, info).wire,
          input: [{ type: "text", text: WARMUP_TEXT, text_elements: [] }],
        },
        signal,
        (late) => {
          const id = rec(late.turn)?.id;
          if (typeof id === "string" && turnId === null) {
            turnId = id;
            interrupt();
          }
        },
      );
      const id = rec(started.turn)?.id;
      if (typeof id !== "string") throw new CodexRefused("provider_unavailable");
      turnId = id;
      const replay = beforeTurn ?? [];
      beforeTurn = null;
      for (const [method, params] of replay) notify(method, params);
      if (signal.aborted) throw new CodexRefused("provider_unavailable");
      await finished;
      return thread;
    } catch (cause) {
      interrupt();
      this.drop(thread);
      throw cause;
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (this.sinks.get(thread)?.notify === notify) this.sinks.delete(thread);
    }
  }

  /**
   * The plan check: version, sign-in, the image models the plan offers and the chosen one's
   * effort, then the limit. `fresh` starts a new process when no step or warm thread holds it, and
   * otherwise reads the account again, so a sign-in, a sign-out or an API-key login made since is
   * seen. The model list is read again on every check. `keep` never starts a new process over a
   * verified one: the look at the installed Codex ran out of time, so nothing better is known.
   */
  async check(
    model: string,
    fresh: boolean,
    signal: AbortSignal,
    keep = false,
  ): Promise<CodexPlanCheck> {
    // A warm thread waiting for a request counts as running: a recheck never throws it away.
    const warm = this.allLanes().some((lane) => lane.ready !== null || lane.warming !== null);
    // A process that stays (a step or a warm thread holds it) has its account read again below.
    // A step counts from the moment it enters `run`, before its thread exists.
    const kept =
      fresh &&
      this.transport !== null &&
      (this.active > 0 || this.sinks.size > 0 || warm || (keep && this.verified));
    if (fresh && !kept) this.restart();
    let effort: string | null = null;
    let models: readonly CodexPlanModel[] = [];
    try {
      await this.connect(signal);
      // A process kept for its warm threads read the account at its handshake. A fresh check reads
      // it again, so a sign-out or a switch to an API key is seen while Ask Persi is open.
      if (kept) await this.accountHeld(signal);
      models = await this.listModels(signal);
      const chosen = models.find((entry) => entry.id === model);
      if (chosen === undefined) {
        this.missing.add(model);
        return { state: "no_model", version: this.version, effort: null, models };
      }
      effort = chosen.effort;
    } catch (cause) {
      return {
        state: cause instanceof CodexRefused ? cause.plan : "check_failed",
        version: this.version ?? this.seenVersion,
        effort: null,
        models,
      };
    }
    // A failed read keeps a reached limit (a recheck during an outage never lifts it) and otherwise
    // leaves the limit unknown, with a turn Codex refused still holding. An unknown limit is no
    // ready plan: a spent plan would draw on bought credits.
    if (!(await this.readLimit(signal)) && this.limit?.reached !== true)
      this.limit = this.held(null);
    return {
      state: this.limit === null ? "check_failed" : this.limit.reached ? "limit_reached" : "ready",
      version: this.version,
      effort,
      models,
    };
  }

  /**
   * The fixed code for a failed turn. A used-up plan is remembered as reached, so the setup shows
   * it before the next check; its reset time comes from the next limit read or update.
   */
  private failureCode(error: unknown): LiveAgentTurnError {
    const info = rec(error)?.codexErrorInfo;
    if (info === "usageLimitExceeded") {
      this.holdRefusal(null);
      return "provider_rate_limited";
    }
    if (tooManyRequests(error)) return "provider_rate_limited";
    if (info === "unauthorized") return "provider_auth";
    return "provider_unavailable";
  }

  /** Reads the plan limit now. False when the read failed; the last value is then kept. */
  private async readLimit(signal: AbortSignal): Promise<boolean> {
    const read = await this.request("account/rateLimits/read", null, signal).catch(() => null);
    if (read === null) return false;
    const limit = limitOf(read);
    const used = fullestWindow(read)?.usedPercent ?? null;
    this.reading =
      limit === null ? null : { value: read, atMs: this.now(), full: fullWindows(read) };
    this.unread = false;
    this.limit = this.held(limit, used);
    return true;
  }

  /**
   * A limit update is sparse: what it leaves out keeps the last complete reading's value and is
   * never permission by itself. When a window is full and only an older reading, or one from before
   * that very window was full, would still allow use, the limit is unknown until the next complete
   * reading, whatever other updates say. The next step takes that reading before it sends anything.
   */
  private limitUpdated(params: Rec): void {
    const { reading } = this;
    if (reading !== null) reading.value = mergedReading(reading.value, params);
    const update = limitOf(params);
    if (update === null) return;
    const value = reading?.value ?? params;
    const limit = limitOf(value) ?? update;
    if (reading !== null && !limit.reached) {
      const full = fullWindows(value);
      const old = this.now() - reading.atMs > LIMIT_READING_FRESH_MS;
      if (full.some((window) => old || !reading.full.some((known) => sameWindow(known, window))))
        this.unread = true;
    }
    if (this.unread && !limit.reached) this.limit = this.held(null);
    else this.limit = this.held(limit, fullestWindow(value)?.usedPercent ?? null);
  }

  /** Codex answers the one request that asked again after a refusal: the plan has room. */
  private retryAnswered(): void {
    if (this.refusal?.retrying !== true) return;
    this.refusal = null;
    this.limit = this.reading === null || this.unread ? null : limitOf(this.reading.value);
  }

  /** The request that asked again is over. Without an answer, the next one may ask. */
  private endRetry(retry: LimitRefusal | null): void {
    if (retry !== null) retry.retrying = false;
  }

  /**
   * A usage-limit refusal of a step (by Codex, or by the capacity gate with its reset time): the
   * limit counts as reached from now, so no step or warm-up sends anything until the hold ends.
   */
  holdRefusal(resetsAtMs: number | null): void {
    const windowResetMs = resetsAtMs ?? this.limit?.resetsAtMs ?? null;
    this.refusal = { windowResetMs, usedPercent: this.usage, atMs: this.now(), retrying: false };
    this.limit = { reached: true, resetsAtMs: windowResetMs };
  }

  /**
   * A limit read or update, with a turn refusal still in force laid over it. Null in: no new
   * reading. The refusal ends at the reset of the window it came in, when a reading shows a later
   * window or a reached limit, or after `REFUSAL_HOLD_MS` with no reset time known.
   */
  private held(
    limit: CodexPlanLimit | null,
    usedPercent: number | null = null,
  ): CodexPlanLimit | null {
    if (limit !== null) this.usage = usedPercent;
    const refusal = this.refusal;
    if (refusal === null) return limit;
    if (limit?.reached === true) {
      this.refusal = null;
      return limit;
    }
    const window = limit?.resetsAtMs ?? null;
    // A refusal before any reading binds to the first one.
    if (refusal.windowResetMs === null && window !== null) refusal.windowResetMs = window;
    if (refusal.usedPercent === null && usedPercent !== null) refusal.usedPercent = usedPercent;
    const now = this.now();
    const over =
      (refusal.windowResetMs === null
        ? now - refusal.atMs >= REFUSAL_HOLD_MS
        : now >= refusal.windowResetMs || (window !== null && window > refusal.windowResetMs)) ||
      (usedPercent !== null && refusal.usedPercent !== null && usedPercent < refusal.usedPercent);
    if (over) {
      this.refusal = null;
      return limit;
    }
    return { reached: true, resetsAtMs: refusal.windowResetMs };
  }

  /**
   * Refuses a step while the plan limit is reached, so a spent plan never runs on bought credits.
   * A reached or unknown limit is read again first. A limit that stays unknown (the read failed or
   * was not understood) refuses too: a spent plan would draw on bought credits.
   *
   * Answers the refusal this request may ask again under, or null. Only a `real` request asks, one
   * at a time, `REFUSAL_RETRY_MS` after the refusal, and only when a reading taken now shows room
   * and no credits it could spend.
   *
   * A full window that was still allowed is read again once that reading is old: credits bought
   * since would pay for the step.
   *
   * The capacity gate asked only about the chosen model, so a `standIn` must also have room in its
   * own limit, and an old reading is taken again for it. A `model` that the last reading shows
   * used up is asked about again too: its limit may have reset since.
   */
  private async admitLimit(
    signal: AbortSignal,
    model: string,
    standIn: string | null,
    real = false,
  ): Promise<LimitRefusal | null> {
    const old = this.reading === null || this.now() - this.reading.atMs > LIMIT_READING_FRESH_MS;
    if (
      this.limit?.reached === false &&
      this.reading !== null &&
      old &&
      (fullestWindow(this.reading.value)?.usedPercent ?? 0) >= 100
    )
      this.limit = null;
    // A new process starts with no limit known; a turn refusal still holds over it.
    if (this.limit === null) this.limit = this.held(null);
    const read =
      (this.limit === null ||
        this.limit.reached ||
        this.spent(model) ||
        (standIn !== null && old)) &&
      (await this.readLimit(signal))
        ? this.reading
        : null;
    if (this.limit === null) throw new CodexRefused("provider_unavailable", "check_failed");
    // The old reading says nothing about a stand-in's limit now.
    if (standIn !== null && old && read === null)
      throw new CodexRefused("provider_unavailable", "check_failed");
    if (this.spent(model)) throw new CodexRefused("provider_rate_limited", "limit_reached");
    if (!this.limit.reached) return null;
    const { refusal } = this;
    if (
      real &&
      read !== null &&
      refusal !== null &&
      !refusal.retrying &&
      this.now() - refusal.atMs >= REFUSAL_RETRY_MS &&
      provesNoCredits(codexSnapshot(read.value))
    ) {
      refusal.retrying = true;
      return refusal;
    }
    throw new CodexRefused("provider_rate_limited", "limit_reached");
  }

  /**
   * The last check before a turn goes out, warm-ups too: the plan and the very model it runs on may
   * have filled up since `admitLimit`. The caller first reads an unknown limit again. A reached
   * limit passes only for the request that asks again.
   */
  private checkSend(model: string, retry: LimitRefusal | null): void {
    if (this.limit === null) throw new CodexRefused("provider_unavailable", "check_failed");
    if (this.spent(model) || (this.limit.reached && (retry === null || this.refusal !== retry)))
      throw new CodexRefused("provider_rate_limited", "limit_reached");
  }

  /** The shared handshake, started once per process. */
  private connect(signal: AbortSignal): Promise<void> {
    if (this.ready === null) {
      const ready = this.handshake();
      this.ready = ready;
      ready.catch(() => {
        if (this.ready === ready) this.transport?.close();
      });
    }
    return untilAborted(this.ready, signal);
  }

  /**
   * One request. With a signal, a cancel rejects at once; a reply that still comes goes to `late`
   * (to clean up what the request started), and the entry is dropped after `LATE_REPLY_MS`.
   */
  private request(
    method: string,
    params: unknown,
    signal?: AbortSignal,
    late?: (result: Rec) => void,
  ): Promise<Rec> {
    const id = this.nextId++;
    const model = method === "turn/start" ? rec(params)?.model : undefined;
    return new Promise((resolve, reject) => {
      const transport = this.transport;
      if (transport === null) return reject(new CodexRefused("provider_unavailable"));
      if (typeof model === "string" && this.callsLately(model) >= 0)
        this.calls.get(model)!.push(this.now());
      if (signal?.aborted) return reject(new CodexRefused("provider_unavailable"));
      const onAbort = () => {
        reject(new CodexRefused("provider_unavailable"));
        let replied = false;
        AbortSignal.timeout(LATE_REPLY_MS).addEventListener(
          "abort",
          () => {
            if (!replied) this.pending.delete(id);
          },
          { once: true },
        );
        this.pending.set(id, (message) => {
          replied = true;
          const result = rec(message.result);
          if (message.error === undefined && result !== null) late?.(result);
        });
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, (message) => {
        signal?.removeEventListener("abort", onAbort);
        if (message.error !== undefined || rec(message.result) === null)
          reject(new CodexRefused("provider_unavailable", "check_failed", rec(message.error)));
        else resolve(rec(message.result)!);
      });
      transport.write(JSON.stringify({ jsonrpc: "2.0", method, id, params }) + "\n");
    });
  }

  private notifyServer(method: string, params: unknown): void {
    this.transport?.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  private onClosed = () => {
    this.transport = null;
    this.ready = null;
    this.verified = false;
    this.forgetServed();
    this.models.clear();
    // The next process may be another account: its limit and version are read again.
    this.forgetLimit();
    this.version = null;
    for (const settle of this.pending.values()) settle({ error: "closed" });
    this.pending.clear();
    const sinks = [...this.sinks.values()];
    this.sinks.clear();
    for (const sink of sinks)
      sink.push({ type: "end", reason: "error", code: "provider_unavailable" });
    // Threads live in the process: a warm thread is gone with it.
    for (const lane of this.allLanes()) lane.ready = null;
    this.letGo.clear();
    // The next process may be another release.
    this.noIsolation = false;
  };

  private onLine = (line: string) => {
    let message: Rec | null;
    try {
      message = rec(JSON.parse(line));
    } catch {
      message = null;
    }
    if (message === null) return this.transport?.close();
    const id = message.id;
    if (typeof message.method === "string" && id !== undefined && id !== null) {
      // The one request ever taken: the `look` call of an open turn, answered by its next screen.
      const asked = rec(message.params);
      if (message.method === "item/tool/call" && typeof asked?.threadId === "string") {
        if (this.sinks.get(asked.threadId)?.toolCall?.(id, asked) === true)
          return this.retryAnswered();
      }
      // An approval or any other request from the server: answer no, and refuse its turn.
      this.refuseRequest(id);
      const thread = rec(message.params)?.threadId;
      const sink = typeof thread === "string" ? this.sinks.get(thread) : undefined;
      if (sink) sink.refuse();
      // A thread already let go has no turn left to refuse, and no other thread is at fault.
      else if (typeof thread === "string" && this.letGo.has(thread)) return;
      else for (const each of [...this.sinks.values()]) each.refuse();
      return;
    }
    if (typeof id === "number") {
      const settle = this.pending.get(id);
      this.pending.delete(id);
      settle?.(message);
      return;
    }
    const params = rec(message.params);
    if (typeof message.method !== "string" || params === null) return;
    if (message.method === "account/rateLimits/updated") {
      this.limitUpdated(params);
      return;
    }
    if (message.method === "item/agentMessage/delta") this.retryAnswered();
    const thread = params.threadId;
    if (typeof thread !== "string") return;
    this.sinks.get(thread)?.notify(message.method, params);
  };

  private handshake(): Promise<void> {
    this.seenVersion = null;
    this.transport = this.open({ line: this.onLine, closed: this.onClosed });
    this.stats.processes += 1;
    const steps = (async () => {
      const hello = await this.request("initialize", {
        clientInfo: { name: "persi_live_agent", version: "1.0.0" },
        // For the isolated threads of open turns. It turns no feature or tool on: every guarded
        // one still has to read back as off below.
        capabilities: { experimentalApi: true, requestAttestation: false },
      });
      this.version = codexVersion(hello.userAgent);
      this.seenVersion = this.version;
      if (!testedCodexVersion(hello.userAgent))
        throw new CodexRefused("provider_unavailable", "untested_version");
      this.notifyServer("initialized", null);
      // Both reads go out together: `account/read` is most of the handshake (t79).
      const configRead = this.request("config/read", { cwd: this.cwd, includeLayers: false });
      const accountRead = this.request("account/read", {});
      accountRead.catch(() => undefined);
      const read = await configRead;
      const config = rec(read.config);
      // Each guarded feature and strict setting must read back as set: one the client leaves out
      // (renamed, dropped) is refused, never taken as off.
      const features = config === null ? null : rec(config.features);
      if (
        config === null ||
        features === null ||
        !codexNativeRouteVerified(config as never) ||
        GUARDED_FEATURES.some((key) => features[key] !== false) ||
        !strictSettingsHeld(config)
      )
        throw new CodexRefused("provider_unavailable");
      const configured = rec(config.mcp_servers);
      if (configured === null) throw new CodexRefused("provider_unavailable");
      this.servers = Object.fromEntries(
        Object.keys(configured).map((name) => [name, { enabled: false }]),
      );
      // Only the account type is read. The email and plan name in the reply are not kept.
      const account = await accountRead;
      const signedIn = rec(account.account);
      if (signedIn === null) throw new CodexRefused("provider_auth", "signed_out");
      // An API key (or a cloud account) bills per use: refused, never used instead of the plan.
      if (signedIn.type !== "chatgpt") throw new CodexRefused("provider_auth", "api_key");
      this.verified = true;
    })();
    return withTimeout(steps, HANDSHAKE_MS);
  }

  /**
   * Reads the account again. Anything but a ChatGPT sign-in drops every warm thread and ends the
   * process, so no turn goes on in the old one, and refuses like the handshake does. The sessions
   * stay open: a later warm-up starts a new process, whose handshake checks the account again.
   */
  private async accountHeld(signal: AbortSignal): Promise<void> {
    const account = rec((await this.request("account/read", {}, signal)).account);
    if (account !== null && account.type === "chatgpt") return;
    for (const lane of this.allLanes()) this.idle(lane);
    this.restart();
    if (account === null) throw new CodexRefused("provider_auth", "signed_out");
    throw new CodexRefused("provider_auth", "api_key");
  }

  /** Every image model the plan lists now, left-out models removed. Refreshes the cache. */
  private async listModels(signal: AbortSignal): Promise<readonly CodexPlanModel[]> {
    const found: CodexPlanModel[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const list = await this.request(
        "model/list",
        { limit: 100, ...(cursor === undefined ? {} : { cursor }) },
        signal,
      );
      if (!Array.isArray(list.data)) throw new CodexRefused("provider_unavailable");
      for (const entry of (list.data as unknown[]).map(rec)) {
        const info = modelOf(entry);
        if (info === null || found.some((each) => each.id === info.id)) continue;
        found.push(info);
        const listed = entry?.supportedReasoningEfforts;
        this.efforts.set(
          info.id,
          new Set(Array.isArray(listed) ? listed.map((each) => rec(each)?.reasoningEffort) : []),
        );
      }
      if (typeof list.nextCursor !== "string" || list.nextCursor === "") break;
      cursor = list.nextCursor;
    }
    this.models.clear();
    this.missing.clear();
    for (const info of found) this.models.set(info.id, info);
    return found;
  }

  /** The model once it is shown to take pictures on this plan. */
  private async modelReady(model: string, signal: AbortSignal): Promise<CodexPlanModel> {
    const known = this.models.get(model);
    if (known !== undefined) return known;
    await this.listModels(signal);
    const info = this.models.get(model);
    if (info !== undefined) return info;
    this.missing.add(model);
    throw new CodexRefused("not_configured", "no_model");
  }

  /**
   * A new read-only ephemeral thread with the base instructions; checked before it is used. With
   * `isolated`, one that holds the `look` tool and nothing else, or null when this client did not
   * start it: an older one ignores the field and would add its own tools, so only a reply that
   * names the isolation counts.
   */
  private async startThread(
    model: string,
    system: string,
    effort: string | null,
    signal: AbortSignal,
    isolated = false,
  ): Promise<string | null> {
    // A thread that starts after a cancel is let go at once; it never gets the screen.
    const unsubscribeLate = (result: Rec) => {
      const late = rec(result.thread)?.id;
      if (typeof late === "string" && this.transport !== null)
        this.request("thread/unsubscribe", { threadId: late }).catch(() => undefined);
    };
    const params = {
      model,
      modelProvider: "openai",
      cwd: this.cwd,
      sandbox: "read-only",
      approvalPolicy: "untrusted",
      ephemeral: true,
      baseInstructions: system,
      ...(isolated
        ? {
            developerInstructions: OPEN_DEVELOPER_TEXT,
            isolatedDynamicTools: true,
            environments: [],
            dynamicTools: [LOOK_TOOL],
          }
        : {}),
      config: {
        mcp_servers: this.servers,
        "shell_environment_policy.inherit": "none",
        // The thread, and the screen in it, leaves memory as soon as it is unsubscribed.
        thread_unload_delay_secs: 0,
        ...(effort === null ? {} : { model_reasoning_effort: effort }),
      },
    };
    const transport = this.transport;
    let started: Rec;
    try {
      started = await this.request("thread/start", params, signal, unsubscribeLate);
    } catch (cause) {
      if (!isolated || signal.aborted || transport === null || this.transport !== transport)
        throw cause;
      // Refused by a live client: this screen runs the other way. Only an error that shows the
      // client does not know the fields says so for the next one too.
      if (cause instanceof CodexRefused && isolationUnsupported(cause.rpc)) this.noIsolation = true;
      return null;
    }
    if (signal.aborted) {
      unsubscribeLate(started);
      throw new CodexRefused("provider_unavailable");
    }
    if (isolated && started.isolatedDynamicTools !== true) {
      unsubscribeLate(started);
      this.noIsolation = true;
      return null;
    }
    const thread = rec(started.thread)?.id;
    if (
      typeof thread !== "string" ||
      started.model !== model ||
      (started.modelProvider !== undefined && started.modelProvider !== "openai") ||
      (effort !== null &&
        started.reasoningEffort !== undefined &&
        started.reasoningEffort !== effort) ||
      this.sinks.has(thread)
    ) {
      unsubscribeLate(started);
      throw new CodexRefused("provider_unavailable");
    }
    return thread;
  }

  private readonly openHost: OpenHost = {
    request: (method, params, signal, late) => this.request(method, params, signal, late),
    answer: (id, result) =>
      this.transport?.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n"),
    refuse: (id) => this.refuseRequest(id),
    failure: (error) => this.failureCode(error),
    heldBack: (error, model) => this.heldBack(error, model),
    closed: (turn) => {
      if (this.opens.get(turn.key.session) === turn) this.opens.delete(turn.key.session);
      this.drop(turn.thread);
    },
  };

  private refuseRequest(id: unknown): void {
    this.transport?.write(
      JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "refused" } }) + "\n",
    );
  }

  /**
   * One screen of a request on its open turn: the answer to a waiting `look`, a further turn on the
   * same thread, or a new isolated thread. Returns false, with nothing sent, when this client
   * cannot isolate a thread. The reply ends when the model looks or finishes; until then a cancel,
   * the deadline or a reader that left closes the thread. After it, only the turn's own timer, a
   * different request and the session do.
   */
  private async *runOpen(
    call: PlannerCall & { readonly jpeg: string },
    options: CodexRunOptions,
    session: string,
    wanted: NonNullable<CodexRunOptions["open"]>,
    frame: NonNullable<CodexRunOptions["lines"]>,
    screenSent: () => void,
    chosen: string,
    deadline: AbortSignal,
  ): AsyncGenerator<PlannerEvent, boolean> {
    this.active++;
    const standIn = call.model === chosen ? null : call.model;
    const queue: PlannerEvent[] = [];
    let wake: (() => void) | null = null;
    const push = (event: PlannerEvent) => {
      queue.push(event);
      wake?.();
    };
    const signal = AbortSignal.any([call.signal, deadline]);
    const stopped = () => signal.aborted || this.ended.has(session);
    let turn: OpenTurn | null = null;
    /** The open turn this call found, and how far it was: only then is it this call's to close. */
    const found = this.opens.get(session);
    const foundAt = found?.screens;
    /** The model looked or finished: the thread outlives this reply. */
    let clean = false;
    let retry: LimitRefusal | null = null;
    const onAbort = () => {
      if (!clean) turn?.close();
      wake?.();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      await this.connect(signal);
      if (stopped()) throw new CodexRefused("provider_unavailable");
      const info = await this.modelReady(call.model, signal);
      if (stopped()) throw new CodexRefused("provider_unavailable");
      // Every screen passes the plan limit, also one that answers a waiting call.
      retry = await this.admitLimit(signal, call.model, standIn, true);
      if (stopped()) throw new CodexRefused("provider_unavailable");
      const key: OpenKey = {
        session,
        request: wanted.request,
        model: call.model,
        effort: info.effort,
        tier: resolvePlanTier(options.tier, info).wire,
        system: wanted.system,
      };
      const held = this.opens.get(session);
      if (held !== undefined && !held.serves(key)) held.close();
      else if (held !== undefined) turn = held;
      const continued = turn !== null;
      let lane: Lane | undefined;
      if (turn === null) {
        // Nothing was sent: the caller runs this screen the other way.
        if (this.noIsolation) {
          clean = true;
          return false;
        }
        lane = this.openLanes.get(session);
        if (lane?.model !== call.model || lane.system !== wanted.system) lane = undefined;
        if (lane !== undefined) {
          this.touch(lane);
          lane.tier = options.tier;
        }
        let thread: string | null = lane?.ready ?? null;
        const warm = thread !== null;
        if (lane !== undefined) lane.ready = null;
        thread ??= await this.startThread(call.model, wanted.system, info.effort, signal, true);
        if (thread === null) {
          this.stats.openFallbacks += 1;
          clean = true;
          return false;
        }
        if (stopped() || this.opens.has(session)) {
          this.drop(thread);
          throw new CodexRefused("provider_unavailable");
        }
        const opened = new OpenTurn(this.openHost, key, thread);
        turn = opened;
        this.opens.set(session, opened);
        this.sinks.set(thread, {
          push: (event) => {
            if (event.type === "end") opened.gone();
          },
          refuse: () => opened.refuse(),
          notify: (method, params) => opened.notify(method, params),
          toolCall: (id, params) => opened.toolCall(id, params),
        });
        if (lane !== undefined) lane.requests += 1;
        if (warm) this.stats.warmTurns += 1;
        else this.stats.freshTurns += 1;
        this.stats.openTurns += 1;
        options.onThread?.(warm, "started", call.model);
      } else {
        this.stats.openLooks += 1;
        options.onThread?.(true, "continued", call.model);
      }
      if (this.limit === null) await this.readLimit(signal);
      if (signal.aborted) throw new CodexRefused("provider_unavailable");
      this.checkSend(call.model, retry);
      await turn.show({
        context: continued ? wanted.lookContext : call.context,
        jpeg: call.jpeg,
        frame,
        maxOutputTokens: call.maxOutputTokens,
        signal,
        push,
      });
      screenSent();
      // The spare for the next request is warmed once this screen has gone out.
      if (lane !== undefined) this.refill(lane);
      if (signal.aborted) throw new CodexRefused("provider_unavailable");
      yield { type: "headers" };
      for (;;) {
        while (queue.length > 0) {
          // A cancel that comes before the end was read is still a cancel: the thread went.
          if (signal.aborted) throw new CodexRefused("provider_timeout");
          const event = queue.shift()!;
          if (event.type === "end" && event.reason === "stop") {
            clean = true;
            if (lane !== undefined) lane.failures = 0;
          }
          yield event;
          if (event.type === "end") return true;
        }
        if (signal.aborted) throw new CodexRefused("provider_timeout");
        await new Promise<void>((resolve) => (wake = resolve));
        wake = null;
      }
    } catch (cause) {
      if (call.signal.aborted) return true;
      yield {
        type: "end",
        reason: "error",
        code: deadline.aborted
          ? "provider_timeout"
          : cause instanceof CodexRefused
            ? cause.code
            : "provider_unavailable",
      };
      return true;
    } finally {
      this.active--;
      this.endRetry(retry);
      signal.removeEventListener("abort", onAbort);
      // Cancelled, refused, timed out or left unread: nothing of this request stays open.
      // A later reply of the same request may hold the session by now: that turn is not closed.
      if (!clean) {
        turn?.close();
        if (found?.key.request === wanted.request && found.screens === foundAt) found.close();
      }
    }
  }

  /**
   * One planner call. When OpenAI holds the chosen model back before it wrote anything, the same
   * call runs on another allowed model of the same plan, for the same recipient, at no other cost
   * and within the same deadline.
   */
  async *run(call: PlannerCall, options: CodexRunOptions = {}): AsyncGenerator<PlannerEvent> {
    const { session, open } = options;
    const deadline = AbortSignal.timeout(PLANNER_DEADLINE_MS);
    let headers = false;
    for (;;) {
      const model = this.answering(call.model, session, open?.request);
      if (session !== undefined)
        for (const lane of [
          this.openLanes.get(session),
          this.lanes.get(session),
          ...(this.checks.get(session)?.lanes ?? []),
        ])
          if (lane !== undefined) this.follow(lane);
      if (model !== call.model) this.stats.standIns += 1;
      let wrote = false;
      let again = false;
      for await (const event of this.runOn({ ...call, model }, options, call.model, deadline)) {
        if (event.type === "headers") {
          if (headers) continue;
          headers = true;
        }
        if (event.type === "text") wrote = true;
        // Each pass rules out one more model, so this ends once none is left.
        again =
          event.type === "end" &&
          event.code === "provider_rate_limited" &&
          !wrote &&
          !call.signal.aborted &&
          (this.answering(model) !== model || (model !== call.model && this.spent(model)));
        if (again) break;
        yield event;
      }
      if (!again) return;
    }
  }

  /** The call on one model. A screen that names its request runs on that request's open turn. */
  private async *runOn(
    call: PlannerCall,
    options: CodexRunOptions,
    chosen: string,
    deadline: AbortSignal,
  ): AsyncGenerator<PlannerEvent> {
    const { session, open, lines } = options;
    const { jpeg } = call;
    const sent = jpeg === undefined ? null : this.screenStarts();
    try {
      if (session !== undefined && open !== undefined && lines !== undefined && jpeg && sent) {
        const screen = { ...call, jpeg };
        if (yield* this.runOpen(screen, options, session, open, lines, sent, chosen, deadline))
          return;
        if (call.signal.aborted) return;
      } else if (session !== undefined && jpeg !== undefined) {
        // A screen outside the open request: what waited for the next one is over.
        this.opens.get(session)?.close();
      }
      yield* this.runClosed(call, options, sent, chosen, deadline);
    } finally {
      sent?.();
    }
  }

  private async *runClosed(
    call: PlannerCall,
    options: CodexRunOptions,
    screenSent: (() => void) | null,
    chosen: string,
    deadline: AbortSignal,
  ): AsyncGenerator<PlannerEvent> {
    this.active++;
    const standIn = call.model === chosen ? null : call.model;
    const queue: PlannerEvent[] = [];
    let wake: (() => void) | null = null;
    let finished = false;
    const push = (event: PlannerEvent) => {
      if (finished) return;
      if (event.type === "end") finished = true;
      queue.push(event);
      wake?.();
    };
    let threadId: string | null = null;
    let turnId: string | null = null;
    /** The turn (and the screen in it) went to the thread: it can never serve another request. */
    let sent = false;
    let warm = false;
    /** The process the warm thread lives in. */
    let process = 0;
    let interrupted = false;
    let retry: LimitRefusal | null = null;
    /** The app-server said this turn is over; anything else still running is interrupted. */
    let completed = false;
    // At most once per turn, and only once the turn has an id.
    const interrupt = () => {
      if (interrupted || threadId === null || turnId === null) return;
      interrupted = true;
      this.request("turn/interrupt", { threadId, turnId }).catch(() => undefined);
    };
    const onAbort = () => {
      interrupt();
      finished = true;
      wake?.();
    };
    const signal = AbortSignal.any([call.signal, deadline]);
    signal.addEventListener("abort", onAbort, { once: true });
    // Only a screen turn of an open session for the same model and instructions takes its thread.
    const { session } = options;
    // A session that warms open turns gets this kind of lane with its first screen that needs one.
    if (
      session !== undefined &&
      call.jpeg !== undefined &&
      !this.lanes.has(session) &&
      this.openLanes.has(session)
    )
      this.laneFor(session, chosen, call.system, false);
    const found = session === undefined ? undefined : this.lanes.get(session);
    let lane =
      found !== undefined &&
      !found.closed &&
      call.jpeg !== undefined &&
      found.model === call.model &&
      found.system === call.system
        ? found
        : undefined;
    const pool =
      options.check === true && session !== undefined && call.jpeg === undefined
        ? this.checkPool(session, chosen, call.system)
        : undefined;
    if (pool !== undefined) pool.running += 1;
    /** The session closed while this check was on its way: its text is not sent. */
    const checkEnded = () =>
      options.check === true &&
      session !== undefined &&
      (pool?.closed === true || this.ended.has(session));
    try {
      await this.connect(signal);
      if (signal.aborted) throw new CodexRefused("provider_unavailable");
      // Named on every thread and turn, so the person's own Codex default never applies.
      const info = await this.modelReady(call.model, signal);
      const effort =
        options.effort !== undefined && this.efforts.get(call.model)?.has(options.effort)
          ? options.effort
          : info.effort;
      const tier = resolvePlanTier(options.tier, info).wire;
      if (signal.aborted) throw new CodexRefused("provider_unavailable");
      retry = await this.admitLimit(signal, call.model, standIn, true);
      if (signal.aborted) throw new CodexRefused("provider_unavailable");
      if (checkEnded()) throw new CodexRefused("provider_unavailable");
      if (pool !== undefined) lane = this.checkLane(session!, pool, call.model);
      let thread: string;
      // Another call may have moved the lane to another model while this one waited.
      if (lane !== undefined && lane.ready !== null && lane.model === call.model && !lane.closed) {
        thread = lane.ready;
        lane.ready = null;
        warm = true;
        process = this.stats.processes;
        this.sinks.delete(thread);
      } else thread = (await this.startThread(call.model, call.system, effort, signal))!;
      threadId = thread;
      if (lane !== undefined) {
        this.touch(lane);
        lane.tier = options.tier;
      }
      options.onThread?.(warm, undefined, call.model);
      if (signal.aborted || checkEnded()) throw new CodexRefused("provider_unavailable");
      /**
       * Each agent message by id: `held` waits for its completion, `dropped` is commentary and
       * `done` has completed (its text was forwarded or dropped). Only an item that started as an
       * answer releases lines before `done`, and only lines that parse.
       */
      const items = new Map<string, { kind: "held" | "dropped" | "done"; phase: unknown }>();
      const held = new Map<string, string[]>();
      const early = new Map<string, string[]>();
      /** Characters of a held item already released while it streamed. */
      const released = new Map<string, number>();
      /** Items whose next line did not parse: the rest waits for the completion. */
      const stuck = new Set<string>();
      const limit = call.maxOutputTokens * CHARS_PER_TOKEN;
      let written = 0;
      /** Characters waiting in `held` and `early`, bounded like the output. */
      let buffered = 0;
      let usage: PlannerEvent | null = null;
      // Notifications that arrive before turn/start answers are replayed once its id is known.
      let beforeTurn: [string, Rec][] | null = [];
      const forward = (text: string) => {
        if (written + text.length > limit) {
          push({ type: "text", text: text.slice(0, Math.max(0, limit - written)) });
          interrupt();
          push({ type: "end", reason: "length" });
          return;
        }
        written += text.length;
        if (text !== "") push({ type: "text", text });
      };
      const refuse = () => {
        interrupt();
        push({ type: "end", reason: "refused", code: "provider_bad_output" });
      };
      const hold = (store: Map<string, string[]>, id: string, text: string) => {
        buffered += text.length;
        if (buffered > limit) {
          interrupt();
          push({ type: "end", reason: "length" });
          return;
        }
        store.set(id, [...(store.get(id) ?? []), text]);
      };
      const take = (store: Map<string, string[]>, id: string) => {
        const list = store.get(id) ?? [];
        store.delete(id);
        for (const text of list) buffered -= text.length;
        return list;
      };
      const answerish = (p: unknown) => p === "final_answer" || p === "partial_answer";
      const frame = options.lines;
      /** A complete line that may leave before its item completes. */
      const releasable = (raw: string) => {
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        if (line.trim() === "") return true;
        if (frame === undefined) return false;
        const parsed = parseCommandLine(line, frame, {
          grid: frame.grid,
          elements: frame.elements,
        });
        return STREAMED_KINDS.has(parsed.kind);
      };
      /** Releases the complete lines of a held answer item that parse, in order. */
      const stream = (id: string) => {
        if (frame === undefined || stuck.has(id) || finished) return;
        const known = items.get(id);
        if (known?.kind !== "held" || !answerish(known.phase)) return;
        // One answer at a time: with another item still open, everything waits.
        if ([...items.entries()].some(([other, item]) => other !== id && item.kind === "held"))
          return;
        const text = (held.get(id) ?? []).join("");
        const from = released.get(id) ?? 0;
        let end = from;
        for (;;) {
          const nl = text.indexOf("\n", end);
          if (nl < 0) break;
          if (!releasable(text.slice(end, nl))) {
            stuck.add(id);
            break;
          }
          end = nl + 1;
        }
        if (end === from) return;
        released.set(id, end);
        forward(text.slice(from, end));
      };
      this.sinks.set(thread, {
        push,
        refuse,
        notify: (method, params) => {
          if (beforeTurn !== null) {
            beforeTurn.push([method, params]);
            return;
          }
          // A notification about another turn on this thread can only be stale or foreign: the
          // warm-up turn, or a turn that is not this one.
          if (typeof params.turnId === "string" && turnId !== null && params.turnId !== turnId)
            return;
          if (method === "item/started" || method === "item/completed") {
            const item = rec(params.item);
            if (item === null || typeof item.type !== "string" || !ANSWER_ITEMS.has(item.type))
              return refuse();
            if (item.type !== "agentMessage") return;
            // A message with a delivery came from a user-message tool, not the answer.
            if (item.delivery !== undefined && item.delivery !== null) return refuse();
            if (typeof item.id !== "string") return;
            const phase = item.phase ?? null;
            if (phase !== null && !KNOWN_PHASES.has(phase as string)) return refuse();
            const known = items.get(item.id);
            if (method === "item/started") {
              if (known !== undefined) return;
              const kind = phase === "commentary" ? "dropped" : "held";
              items.set(item.id, { kind, phase });
              const before = take(early, item.id);
              if (kind === "held") for (const text of before) hold(held, item.id, text);
              stream(item.id);
              return;
            }
            // item/completed: the last word on the phase, and the point the rest is released.
            if (known?.kind === "done") return refuse();
            const startPhase = known?.phase ?? null;
            if (phase !== null && startPhase !== null && answerish(phase) !== answerish(startPhase))
              return refuse();
            const text =
              known === undefined
                ? take(early, item.id)
                : known.kind === "held"
                  ? take(held, item.id)
                  : [];
            const kind = known?.kind ?? "held";
            items.set(item.id, { kind: "done", phase });
            if (kind !== "held") return;
            const sent = released.get(item.id) ?? 0;
            // Lines already released belong to an answer only if the completion says so.
            if (sent > 0 && !answerish(phase)) return refuse();
            const words = text.some((each) => each !== "");
            // Released only when the completion itself names an answer. A completion with no
            // phase may be commentary: text in it refuses the turn rather than become input.
            if (!answerish(phase)) return words && phase === null ? refuse() : undefined;
            if (sent === 0) for (const each of text) forward(each);
            else forward(text.join("").slice(sent));
            // The next open answer may stream now.
            for (const [other, each] of items) if (each.kind === "held") stream(other);
            return;
          }
          if (method === "item/agentMessage/delta") {
            if (params.turnId !== turnId || typeof params.itemId !== "string") return;
            if (typeof params.delta !== "string") return refuse();
            const known = items.get(params.itemId);
            if (known === undefined) hold(early, params.itemId, params.delta);
            else if (known.kind === "held") {
              hold(held, params.itemId, params.delta);
              stream(params.itemId);
            }
            // Text for an item that already completed was never classified: refuse it.
            else if (known.kind === "done" && params.delta !== "") return refuse();
            return;
          }
          if (method === "thread/tokenUsage/updated") {
            const last = rec(rec(params.tokenUsage)?.last);
            const input = last?.inputTokens;
            const output = last?.outputTokens;
            if (Number.isSafeInteger(input) && Number.isSafeInteger(output))
              usage = {
                type: "usage",
                inputTokens: input as number,
                outputTokens: output as number,
              };
            return;
          }
          if (method === "turn/completed") {
            const turn = rec(params.turn);
            if (turn?.id !== turnId) return;
            completed = true;
            // An item still open, or text bound to no started item, never completed as an answer:
            // the answer is not whole, and the rest of it was not released.
            const open = [...items.values()].some((item) => item.kind === "held");
            const unbound = [...early.values()].some((list) => list.some((text) => text !== ""));
            if (open || unbound) {
              push({ type: "end", reason: "error", code: "provider_bad_output" });
              return;
            }
            if (usage) push(usage);
            push(
              turn?.status === "completed"
                ? { type: "end", reason: "stop" }
                : { type: "end", reason: "error", code: this.failureCode(turn?.error) },
            );
            return;
          }
          if (method === "error") {
            if (this.heldBack(params.error, call.model)) {
              interrupt();
              push({ type: "end", reason: "error", code: "provider_rate_limited" });
              return;
            }
            // Codex asks the service again by itself. Only an answer with nothing out yet may
            // start over; what it held so far is not part of the new one.
            if (params.willRetry === true && written === 0) {
              for (const [id, item] of items) {
                if (item.kind !== "held") continue;
                items.set(id, { kind: "done", phase: item.phase });
                take(held, id);
              }
              for (const id of [...early.keys()]) take(early, id);
              return;
            }
            push({ type: "end", reason: "error", code: this.failureCode(params.error) });
          }
        },
      });
      // The last checks before the screen is sent: a cancel, or a limit reached since.
      if (this.limit === null) await this.readLimit(signal);
      if (signal.aborted || checkEnded()) throw new CodexRefused("provider_unavailable");
      this.checkSend(call.model, retry);
      // A turn whose start answers after a cancel is interrupted as soon as its id is known.
      const interruptLate = (result: Rec) => {
        const late = rec(result.turn)?.id;
        if (typeof late !== "string" || turnId !== null) return;
        turnId = late;
        interrupt();
      };
      sent = true;
      // Counted only once the request goes out: a cancel before it uses no warm-up.
      if (lane !== undefined) lane.requests += 1;
      if (options.check === true) this.stats[warm ? "warmChecks" : "freshChecks"] += 1;
      else this.stats[warm ? "warmTurns" : "freshTurns"] += 1;
      const turn = await this.request(
        "turn/start",
        {
          threadId: thread,
          model: call.model,
          ...(effort === null ? {} : { effort }),
          serviceTierForTurn: tier,
          input: [
            { type: "text", text: call.context, text_elements: [] },
            ...(call.jpeg === undefined
              ? []
              : [{ type: "image", url: `data:image/jpeg;base64,${call.jpeg}` }]),
          ],
        },
        signal,
        interruptLate,
      );
      const id = rec(turn.turn)?.id;
      if (typeof id !== "string") throw new CodexRefused("provider_unavailable");
      turnId = id;
      screenSent?.();
      // The spare is warmed while this turn runs, once the screen has gone out first.
      if (lane !== undefined) this.refill(lane);
      // A refusal or cancel that came before the turn had an id interrupts it now.
      if (finished || signal.aborted) interrupt();
      const replay = beforeTurn;
      beforeTurn = null;
      const sink = this.sinks.get(thread);
      for (const [method, params] of replay) sink?.notify(method, params);
      if (signal.aborted) {
        interrupt();
        throw new CodexRefused("provider_unavailable");
      }
      yield { type: "headers" };
      for (;;) {
        while (queue.length > 0) {
          const event = queue.shift()!;
          yield event;
          if (event.type === "end") {
            if (event.reason === "stop" && lane !== undefined) lane.failures = 0;
            return;
          }
        }
        if (finished || signal.aborted) {
          if (!call.signal.aborted)
            yield { type: "end", reason: "error", code: "provider_timeout" };
          return;
        }
        await new Promise<void>((resolve) => (wake = resolve));
        wake = null;
      }
    } catch (cause) {
      if (call.signal.aborted) return;
      yield {
        type: "end",
        reason: "error",
        code: deadline.aborted
          ? "provider_timeout"
          : cause instanceof CodexRefused
            ? cause.code
            : "provider_unavailable",
      };
    } finally {
      this.active--;
      this.endRetry(retry);
      signal.removeEventListener("abort", onAbort);
      // A reader that left early (the stream closed, a cap, an error) never leaves the turn running.
      if (!completed) interrupt();
      // The thread served one request: it is let go, with the screen and the request in it. A
      // warm thread a cancel reached before anything was sent to it goes back unused.
      if (threadId !== null) {
        if (
          warm &&
          !sent &&
          lane !== undefined &&
          !lane.closed &&
          lane.model === call.model &&
          lane.ready === null &&
          this.transport !== null &&
          this.stats.processes === process
        ) {
          this.sinks.delete(threadId);
          lane.ready = threadId;
        } else this.drop(threadId);
      }
      if (pool !== undefined) pool.running -= 1;
      if (lane !== undefined) this.refill(lane);
    }
  }
}

/**
 * Line kinds that may leave before their item completes: speech and ink, which cause no input. A
 * command, `done` or a handoff waits for the completion that names the item an answer.
 */
const STREAMED_KINDS = new Set(["ink", "say"]);

/** Too many requests in a short time, not a used-up plan: another model may still answer. */
function tooManyRequests(error: unknown): boolean {
  const info = rec(error)?.codexErrorInfo;
  return (
    info === "rateLimitExceeded" ||
    info === "serverOverloaded" ||
    // It also comes as a lost stream that carries the status.
    Object.values(rec(info) ?? {}).some((each) => rec(each)?.httpStatusCode === 429)
  );
}

/** One image model from a `model/list` entry, or null for any other or a left-out model. */
function modelOf(entry: Rec | null): CodexPlanModel | null {
  if (entry === null) return null;
  const id = typeof entry.model === "string" && entry.model !== "" ? entry.model : entry.id;
  if (typeof id !== "string" || !/^[A-Za-z0-9._:-]{1,100}$/.test(id)) return null;
  if (entry.hidden === true || planModelLeftOut(id)) return null;
  if (!Array.isArray(entry.inputModalities) || !entry.inputModalities.includes("image"))
    return null;
  const effort = lowestEffort(entry.supportedReasoningEfforts);
  if (effort === undefined) return null;
  const tiers = Array.isArray(entry.serviceTiers) ? entry.serviceTiers.map(rec) : [];
  const label =
    typeof entry.displayName === "string" && /^[\x20-\x7e]{1,80}$/.test(entry.displayName)
      ? entry.displayName
      : id;
  return {
    id,
    label,
    effort,
    priority: tiers.some((tier) => tier?.id === PRIORITY_TIER),
    ultrafast: tiers.some((tier) => tier?.id === ULTRAFAST_TIER),
  };
}

const KNOWN_PHASES = new Set(["commentary", "partial_answer", "final_answer"]);

/** The lowest known effort a model lists; null when it lists none, undefined when none is known. */
export function lowestEffort(supported: unknown): string | null | undefined {
  if (!Array.isArray(supported) || supported.length === 0) return null;
  const listed = supported.map((entry) => rec(entry)?.reasoningEffort);
  return EFFORT_ORDER.find((effort) => listed.includes(effort));
}

/**
 * Whether the plan's limit is reached and when it resets, from an `account/rateLimits/read`
 * reply or an `account/rateLimits/updated` notification. The Codex bucket wins over the summary;
 * a snapshot for another bucket is no reading of the plan limit (`codexSnapshot`). Bought credits never lift it: a spent plan with credits left is reached, since a step would
 * then be paid for from the credits. A window at 100% is not reached when the same reading proves
 * that included use goes on (`usageAllowed`): OpenAI still answers then.
 */
export function limitOf(value: Rec): CodexPlanLimit | null {
  const snapshot = codexSnapshot(value);
  if (snapshot === null) return null;
  const windows = [rec(snapshot.primary), rec(snapshot.secondary)].filter(
    (window): window is Rec => window !== null,
  );
  const full = windows.filter(
    (window) => typeof window.usedPercent === "number" && window.usedPercent >= 100,
  );
  const reached = usageDenied(value) || (full.length > 0 && !usageAllowed(value, snapshot));
  // A limit not reached keeps the fullest window's reset: a turn refused now holds until then.
  if (!reached) return { reached: false, resetsAtMs: fullestWindow(value)?.resetsAtMs ?? null };
  // The later reset of the full windows; with none full, the later of any window.
  const resets = (full.length > 0 ? full : windows)
    .map((window) => window.resetsAt)
    .filter((at): at is number => typeof at === "number" && Number.isSafeInteger(at) && at > 0);
  return { reached: true, resetsAtMs: resets.length > 0 ? Math.max(...resets) * 1000 : null };
}

/** Whether a reading or an update says outright that the plan allows no more use. */
export function usageDenied(value: Rec): boolean {
  const snapshot = codexSnapshot(value);
  return (
    value.ordinaryUsageAllowed === false ||
    snapshot?.ordinaryUsageAllowed === false ||
    snapshot?.spendControlReached === true ||
    (typeof snapshot?.rateLimitReachedType === "string" && snapshot.rateLimitReachedType !== "")
  );
}

/**
 * Whether a reading that denies nothing proves that a full window still allows included use: the
 * backend's own permission, a reached type it names as none, and no credits. Only a complete
 * reading can: a sparse update carries no permission, and a missing field is none.
 */
function usageAllowed(value: Rec, snapshot: Rec): boolean {
  return (
    value.ordinaryUsageAllowed === true &&
    (snapshot.rateLimitReachedType === null || snapshot.rateLimitReachedType === "") &&
    provesNoCredits(snapshot)
  );
}

/** Whether a limit snapshot shows that there are no bought credits a turn could spend. */
export function provesNoCredits(snapshot: Rec | null): boolean {
  const credits = rec(snapshot?.credits);
  if (credits === null || credits.hasCredits !== false || credits.unlimited !== false) return false;
  const { balance } = credits;
  if (balance === null || balance === undefined) return true;
  const amount = typeof balance === "string" && balance.trim() !== "" ? Number(balance) : NaN;
  return Number.isFinite(amount) && amount <= 0;
}

/**
 * A complete reading with a sparse update's values over it. An empty value clears nothing. An
 * update for a model's own limit changes only that one.
 */
function mergedReading(reading: Rec, update: Rec): Rec {
  const snapshot = codexSnapshot(update);
  const other = snapshot === null ? rec(update.rateLimits) : null;
  const values = Object.fromEntries(
    Object.entries(snapshot ?? other ?? {}).filter(([, value]) => value != null),
  );
  const { codex: _codex, ...models } = rec(reading.rateLimitsByLimitId) ?? {};
  if (typeof other?.limitId === "string")
    models[other.limitId] = { ...rec(models[other.limitId]), ...values };
  return {
    ordinaryUsageAllowed:
      (snapshot === null ? null : update.ordinaryUsageAllowed) ?? reading.ordinaryUsageAllowed,
    rateLimits: {
      ...codexSnapshot(reading),
      ...(snapshot === null ? {} : values),
      limitId: "codex",
    },
    rateLimitsByLimitId: models,
  };
}

/** The models' own limits in a reading, for `spentModelWindow`. One marked reached counts as full. */
function modelLimits(reading: Rec) {
  const models = Object.entries(rec(reading.rateLimitsByLimitId) ?? {}).flatMap(([id, value]) => {
    const bucket = rec(value);
    if (bucket === null || id === "codex") return [];
    const full = usageDenied({ rateLimits: { ...bucket, limitId: "codex" } });
    const window = (at: unknown) => (full && rec(at) ? { ...rec(at), usedPercent: 100 } : at);
    const windowless = rec(bucket.primary) === null && rec(bucket.secondary) === null;
    const limit = {
      limitName: typeof bucket.limitName === "string" ? bucket.limitName : null,
      primary: full && windowless ? { usedPercent: 100 } : window(bucket.primary),
      secondary: window(bucket.secondary),
    };
    return [[id, limit as CodexRateLimitSnapshot] as const];
  });
  return codexRateLimitsToLimits({
    snapshot: { limitId: "codex" },
    rateLimitsByLimitId: Object.fromEntries(models),
    checkedAt: "",
  });
}

/**
 * The fullest window of a limit reading (the Codex bucket over the summary): its used percent and
 * reset time. Of two equally full windows, the one that resets later. Null with no window.
 */
export function fullestWindow(
  value: Rec,
): { readonly usedPercent: number; readonly resetsAtMs: number | null } | null {
  const snapshot = codexSnapshot(value);
  let best: { usedPercent: number; resetsAtMs: number | null } | null = null;
  for (const window of [rec(snapshot?.primary), rec(snapshot?.secondary)]) {
    if (window === null || typeof window.usedPercent !== "number") continue;
    const at = window.resetsAt;
    const resetsAtMs =
      typeof at === "number" && Number.isSafeInteger(at) && at > 0 ? at * 1000 : null;
    if (
      best === null ||
      window.usedPercent > best.usedPercent ||
      (window.usedPercent === best.usedPercent && (resetsAtMs ?? 0) > (best.resetsAtMs ?? 0))
    )
      best = { usedPercent: window.usedPercent, resetsAtMs };
  }
  return best;
}

/** A window of a reading at 100%: which one, and when it resets. */
interface FullWindow {
  readonly slot: "primary" | "secondary";
  readonly resetsAt: number | null;
}

function fullWindows(value: Rec): FullWindow[] {
  const snapshot = codexSnapshot(value);
  return (["primary", "secondary"] as const).flatMap((slot) => {
    const window = rec(snapshot?.[slot]);
    if (typeof window?.usedPercent !== "number" || window.usedPercent < 100) return [];
    return [{ slot, resetsAt: typeof window.resetsAt === "number" ? window.resetsAt : null }];
  });
}

/** The same full window in the same period. Its reset time may differ by seconds between reads. */
const sameWindow = (a: FullWindow, b: FullWindow): boolean =>
  a.slot === b.slot &&
  (a.resetsAt === b.resetsAt ||
    (a.resetsAt !== null && b.resetsAt !== null && Math.abs(a.resetsAt - b.resetsAt) <= 120));

/**
 * The Codex bucket of a limit reading, else the summary, unless the summary names another bucket
 * (`limitId` set and not `codex`): that one says nothing about the plan limit, so it is null.
 */
function codexSnapshot(value: Rec): Rec | null {
  const codex = rec(rec(value.rateLimitsByLimitId)?.codex);
  if (codex !== null) return codex;
  const summary = rec(value.rateLimits);
  if (summary === null) return null;
  const id = summary.limitId;
  return id === undefined || id === null || id === "codex" ? summary : null;
}

/** Longer than any real `initialize` user agent (about 90 characters); refused unread. */
const MAX_USER_AGENT = 1_000;
/**
 * A release with an optional pre-release, at most 9 + 1 + 9 + 1 + 9 + 61 = 90 characters, so the
 * plan status can carry it (its ids hold 100). The suffix must start with `-` or `.`, so the last
 * digits never compete with it and a long agent that does not match fails in linear time.
 */
const USER_AGENT_VERSION =
  /^[A-Za-z0-9_.-]+\/(\d{1,9}\.\d{1,9}\.\d{1,9}(?:[-.][A-Za-z0-9.-]{1,60})?)(?:\s|$)/;

/** The version in an `initialize` user agent, or null. */
export function codexVersion(userAgent: unknown): string | null {
  if (typeof userAgent !== "string" || userAgent.length > MAX_USER_AGENT) return null;
  return USER_AGENT_VERSION.exec(userAgent)?.[1] ?? null;
}

/**
 * The version in an `initialize` user agent such as `persi_live_agent/0.177.3 (Mac OS ...)`. Only
 * a plain release of a tested line passes; a pre-release, a missing or a malformed agent does not.
 */
export function testedCodexVersion(userAgent: unknown): boolean {
  if (typeof userAgent !== "string" || userAgent.length > MAX_USER_AGENT) return false;
  const version = /^[A-Za-z0-9_.-]+\/(\d+\.\d+\.\d+)(?:\s|$)/.exec(userAgent)?.[1];
  return version !== undefined && testedCodexRelease(version);
}

/** Whether a plain Codex version ("0.177.3") is one the plan route was tested on. */
export function testedCodexRelease(version: string): boolean {
  return planCodexTested(version);
}

/**
 * t101: a `codex` on PATH wins over the copy Persi installs. When that one is a version the plan
 * route refuses (Homebrew moved on to 0.178) and Persi's own copy is installed, the plan uses
 * Persi's copy, so "Install Codex from Settings" is never a dead end. `tested` is the route's own
 * list: the planner's by default, ChatGPT voice passes `voiceCodexTested`.
 */
export function planCodexBinary(
  resolved: { readonly executablePath: string; readonly source: string; readonly version: string },
  managed: { readonly executablePath: string; readonly version: string } | null,
  tested: (version: string) => boolean = testedCodexRelease,
): string {
  if (resolved.source !== "local" || tested(resolved.version)) return resolved.executablePath;
  return managed !== null && tested(managed.version)
    ? managed.executablePath
    : resolved.executablePath;
}

/**
 * The realtime settings a config.toml can point elsewhere: the WebRTC call and WebSocket hosts,
 * the model and the prompts. Each must read back as null. 0.177.3 reports every one of them.
 */
const REALTIME_SETTINGS = [
  "realtime",
  "experimental_realtime_webrtc_call_base_url",
  "experimental_realtime_ws_base_url",
  "experimental_realtime_ws_model",
  "experimental_realtime_start_instructions",
  "experimental_realtime_ws_backend_prompt",
  "experimental_realtime_ws_startup_context",
] as const;

/**
 * Whether a `config/read` answer shows the voice process isolated as `codexArgs()` asks: the
 * native route, every guarded feature read back as false, every strict setting present, every
 * realtime setting null (also one a later release adds) and every MCP server a config.toml lists
 * read back as `enabled: false`, under a name `codexArgs` can turn off. `mcp_servers={}` stops no
 * listed server, so a server that reads back enabled, or with no `enabled` at all, fails. A field
 * the client leaves out (renamed, dropped) fails, never counts as off.
 */
export function codexConfigIsolated(config: unknown): boolean {
  const read = rec(config);
  const features = read === null ? null : rec(read.features);
  const servers = read === null ? null : rec(read.mcp_servers);
  return (
    read !== null &&
    features !== null &&
    codexNativeRouteVerified(read as never) &&
    GUARDED_FEATURES.every((key) => features[key] === false) &&
    strictSettingsHeld(read) &&
    REALTIME_SETTINGS.every((key) => read[key] === null) &&
    Object.entries(read).every(
      ([key, value]) => !key.startsWith("experimental_realtime_") || value === null,
    ) &&
    servers !== null &&
    mcpServerNames(read) !== null &&
    Object.values(servers).every((server) => rec(server)?.enabled === false)
  );
}

/**
 * The settings read back must be the strict ones, each present: no project docs, no skills, no
 * analytics, no update check, no web search, the OpenAI provider and a ChatGPT sign-in. Every
 * tested release reports all of them, also over a config.toml that sets the opposite.
 */
function strictSettingsHeld(config: Rec): boolean {
  const skills = rec(config.skills);
  return (
    config.project_doc_max_bytes === 0 &&
    skills?.include_instructions === false &&
    rec(skills.bundled)?.enabled === false &&
    rec(config.analytics)?.enabled === false &&
    config.check_for_update_on_startup === false &&
    config.web_search === "disabled" &&
    config.model_provider === "openai" &&
    config.forced_login_method === "chatgpt"
  );
}

/** The promise, or a rejection as soon as the signal aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new CodexRefused("provider_unavailable"));
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(new CodexRefused("provider_unavailable")), {
        once: true,
      }),
    ),
  ]);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  const deadline = AbortSignal.timeout(ms);
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      deadline.addEventListener("abort", () => reject(new CodexRefused("provider_timeout")), {
        once: true,
      }),
    ),
  ]);
}

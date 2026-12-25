import type {
  MachineResourceAction,
  MachineResourceOwner,
  MachineResourceOwnerKind,
  MachineResourceProcess,
  MachineResourceSnapshot,
  MachineResourceSummary,
  MachineResourceTotals,
  ResourceMonitorMemoryMetric,
} from "@specweave-studio/contracts";

/**
 * Pure rules behind the machine resource pill and popover (1904 AC-09, AC-14).
 * CPU is always in cores of this machine, memory always names its metric, and
 * every name this file writes itself says Persi. Names that come from the user
 * (thread and project titles, machine names) are shown as they are. A percent is
 * always a share of the whole machine, never of one core (2036).
 */

const GIB = 1024 ** 3;

/** "12.4" and "3.5" from one core up, "0.21" below it. */
export function formatCoreValue(cores: number): string {
  const value = Number.isFinite(cores) && cores > 0 ? cores : 0;
  return value >= 1 ? value.toFixed(1) : value.toFixed(2);
}

export function formatCores(cores: number): string {
  return `${formatCoreValue(cores)} cores`;
}

/** "12.4 of 18 cores". */
export function formatCoresOf(cores: number, cpuCount: number): string {
  return `${formatCoreValue(cores)} of ${cpuCount} cores`;
}

export function formatGigabytes(bytes: number): string {
  const value = Number.isFinite(bytes) && bytes > 0 ? bytes / GIB : 0;
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} GB`;
}

/** A machine's installed memory reads as a whole number: "128 GB". */
export function formatMemoryTotal(bytes: number): string {
  return `${Math.round(Math.max(0, bytes) / GIB)} GB`;
}

const MEMORY_METRIC_LABEL: Record<ResourceMonitorMemoryMetric, string> = {
  footprint: "physical footprint",
  resident: "resident memory",
  private: "private bytes",
};

export function memoryMetricLabel(metric: ResourceMonitorMemoryMetric): string {
  return MEMORY_METRIC_LABEL[metric];
}

/** "2.2 GB physical footprint". */
export function formatMemory(bytes: number, metric: ResourceMonitorMemoryMetric): string {
  return `${formatGigabytes(bytes)} ${memoryMetricLabel(metric)}`;
}

function percent(part: number, whole: number): number {
  if (!(whole > 0)) return 0;
  return Math.round(Math.min(1, Math.max(0, part / whole)) * 100);
}

// ---------------------------------------------------------------------------
// Meters

export type MeterSegmentKey = "task" | "app" | "other" | "free";

export interface MeterSegment {
  readonly key: MeterSegmentKey;
  readonly label: string;
  /** In the meter's unit: cores or bytes. */
  readonly value: number;
  /** Share of the capacity, 0 to 1. */
  readonly share: number;
  /** Whole percent of the machine. The four parts of a meter always add up to 100. */
  readonly percent: number;
  /** As printed: "69%", or "<1%" for a part that is there but rounds to nothing. */
  readonly percentText: string;
}

export interface Meter {
  readonly resource: "cpu" | "memory";
  readonly title: string;
  /** Memory only: which figure it is, "physical footprint". */
  readonly metric: string | null;
  /** "1.36 of 18 cores" or "39.7 of 128 GB". */
  readonly caption: string;
  readonly percent: number;
  readonly segments: ReadonlyArray<MeterSegment>;
  /** Every value in words, so the bar is never colour only. */
  readonly description: string;
}

export const SEGMENT_LABEL: Record<MeterSegmentKey, string> = {
  task: "Persi tasks",
  app: "Persi app",
  other: "Other apps and system",
  free: "Free",
};

/** Under a bar, where four names and four percents share one line. */
export const SEGMENT_SHORT_LABEL: Record<MeterSegmentKey, string> = {
  ...SEGMENT_LABEL,
  other: "Other",
};

const positive = (value: number): number => (Number.isFinite(value) && value > 0 ? value : 0);

// ---------------------------------------------------------------------------
// Share of the machine (2036)

export type MachineResourceKind = "cpu" | "memory";

/** What a share is measured against, for one resource. */
export interface ResourceScale {
  /** The whole machine: its cores, or its installed memory in bytes. */
  readonly capacity: number;
  /**
   * 1 while what is attributed fits. A sample can add up to more than the machine (rounding,
   * a racing child), and resident memory counts shared pages more than once; then every part
   * is scaled down by this, so the bar never overflows and no row can exceed it.
   */
  readonly factor: number;
}

export type MachineScale = Readonly<Record<MachineResourceKind, ResourceScale>>;

export type ScaleTotals = Pick<
  MachineResourceTotals,
  "cpuCount" | "memoryTotalBytes" | "memoryUsedBytes" | "byKind"
>;

/** The one scale the bars and every row share, so a row always agrees with its bar. */
export function machineScale(totals: ScaleTotals): MachineScale {
  const scale = (resource: MachineResourceKind): ResourceScale => {
    const capacity = positive(resource === "cpu" ? totals.cpuCount : totals.memoryTotalBytes);
    const sum = (["thread", "persi", "app", "system"] as const).reduce(
      (total, kind) =>
        total +
        positive(
          resource === "cpu" ? totals.byKind[kind].cpuCores : totals.byKind[kind].memoryBytes,
        ),
      0,
    );
    // RSS can count shared pages more than once and private bytes can be paged out.
    // Keep the host's used/free split and scale the attribution within it.
    const limit =
      resource === "cpu" ? capacity : Math.min(capacity, positive(totals.memoryUsedBytes));
    return { capacity, factor: sum > limit ? limit / sum : 1 };
  };
  return { cpu: scale("cpu"), memory: scale("memory") };
}

/**
 * Cores or bytes as a share of the whole machine, 0 to 1, on the bar's scale. Null when the
 * machine's size is unknown: then there is no percent to show.
 */
export function machineShare(
  value: number,
  resource: MachineResourceKind,
  scale: MachineScale,
): number | null {
  const { capacity, factor } = scale[resource];
  if (!(capacity > 0)) return null;
  return Math.min(1, (positive(value) * factor) / capacity);
}

/** "69%", "<1%" for a small share that is not nothing, "0%", or "" without a share. */
export function formatShare(share: number | null): string {
  if (share === null || !Number.isFinite(share)) return "";
  if (!(share > 0)) return "0%";
  const rounded = Math.round(Math.min(1, share) * 100);
  return rounded < 1 ? "<1%" : `${rounded}%`;
}

/** "69%" for 12.4 of 18 cores; "" when the machine's size is unknown. */
export function shareText(
  value: number,
  resource: MachineResourceKind,
  scale: MachineScale,
): string {
  return formatShare(machineShare(value, resource, scale));
}

/**
 * Whole percents for a bar's parts that add up to exactly `total`: each part rounded down,
 * then the points left over go to the largest remainders.
 */
function wholePercents(shares: ReadonlyArray<number>, total: number): ReadonlyArray<number> {
  const exact = shares.map((share) => positive(share) * 100);
  const sum = exact.reduce((left, right) => left + right, 0);
  if (!(sum > 0) || total <= 0) return exact.map(() => 0);
  // The parts may not add up to the rounded total exactly; spread it in their proportions.
  const scaled = exact.map((value) => (value / sum) * total);
  const floors = scaled.map(Math.floor);
  let left = total - floors.reduce((a, b) => a + b, 0);
  const order = scaled
    .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
    .toSorted((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (const { index } of order) {
    if (left <= 0) break;
    floors[index] = (floors[index] ?? 0) + 1;
    left -= 1;
  }
  return floors;
}

/**
 * Persi tasks, the Persi app and everything else (other apps plus the system
 * remainder), then the free part as the track.
 */
export function meterFromTotals(
  summary: Pick<MachineResourceSummary, "memoryMetric"> & { readonly totals: ScaleTotals },
  resource: "cpu" | "memory",
): Meter {
  const { totals } = summary;
  const pick = (kind: MachineResourceOwnerKind) =>
    resource === "cpu" ? totals.byKind[kind].cpuCores : totals.byKind[kind].memoryBytes;
  const { capacity, factor } = machineScale(totals)[resource];
  const scaled = (value: number) => (capacity > 0 ? positive(value) * factor : 0);
  const task = scaled(pick("thread"));
  const app = scaled(pick("persi"));
  const other = scaled(positive(pick("app")) + positive(pick("system")));
  const used = task + app + other;
  const free = Math.max(0, capacity - used);
  const format = (value: number) =>
    resource === "cpu" ? formatCores(value) : formatGigabytes(value);
  const usedPercent = percent(used, capacity);
  const share = (value: number) => (capacity > 0 ? value / capacity : 0);
  const [taskPercent = 0, appPercent = 0, otherPercent = 0] = wholePercents(
    [share(task), share(app), share(other)],
    usedPercent,
  );
  const segment = (key: MeterSegmentKey, value: number, whole: number): MeterSegment => ({
    key,
    label: SEGMENT_LABEL[key],
    value,
    share: share(value),
    percent: whole,
    // Not for what floating point leaves over when the parts fill the machine exactly.
    percentText: whole === 0 && share(value) > 1e-6 ? "<1%" : `${whole}%`,
  });
  const segments: Array<MeterSegment> = [
    segment("task", task, taskPercent),
    segment("app", app, appPercent),
    segment("other", other, otherPercent),
    segment("free", free, capacity > 0 ? 100 - usedPercent : 0),
  ];
  const caption =
    resource === "cpu"
      ? formatCoresOf(used, totals.cpuCount)
      : `${formatGigabytes(used).replace(" GB", "")} of ${formatMemoryTotal(capacity)}`;
  // "System RAM", never "memory" alone: the disk row sits right below it (1922).
  const title = resource === "cpu" ? "CPU" : "System RAM";
  const metric = resource === "memory" ? `, ${memoryMetricLabel(summary.memoryMetric)}` : "";
  return {
    resource,
    title,
    metric: resource === "memory" ? memoryMetricLabel(summary.memoryMetric) : null,
    caption,
    percent: usedPercent,
    segments,
    description: `${title}${metric}: ${segments
      .map((part) => `${part.label} ${format(part.value)}, ${part.percentText}`)
      .join("; ")}`,
  };
}

// ---------------------------------------------------------------------------
// Owners

export function ownerKindBadge(kind: MachineResourceOwnerKind): "Task" | "Persi" | "Other" {
  return kind === "thread" ? "Task" : kind === "persi" ? "Persi" : "Other";
}

/**
 * The owner's name as shown. The Persi app has a fixed name here, whatever the server sends;
 * another Persi account on this computer keeps the server's name for it.
 */
export function ownerLabel(
  owner: Pick<MachineResourceOwner, "kind" | "label" | "shared" | "accountId">,
): string {
  const label = owner.label.trim();
  if (owner.kind === "persi") {
    return owner.accountId !== undefined && label !== "" ? label : "Persi app";
  }
  if (label !== "") return label;
  return owner.kind === "system"
    ? "System and other users"
    : owner.shared
      ? "Shared preview browser"
      : "Unnamed";
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

function hasPreviewFlag(owner: Pick<MachineResourceOwner, "flags">): boolean {
  return owner.flags.includes("hidden-preview") || owner.flags.includes("paused-preview");
}

/** For the pill: "Lighthouse Run preview", or the thread title cut to fit. */
export function shortOwnerLabel(
  owner: Pick<MachineResourceOwner, "kind" | "label" | "shared" | "projectTitle" | "flags">,
  max = 28,
): string {
  if (owner.kind === "thread" && hasPreviewFlag(owner) && owner.projectTitle) {
    return `${truncate(owner.projectTitle.trim(), max - 8)} preview`;
  }
  return truncate(ownerLabel(owner), max);
}

export interface OwnerDetail {
  /** "Lighthouse Run · idle · 11 processes". */
  readonly text: string;
  /** Shown as warning text. */
  readonly warnings: ReadonlyArray<string>;
}

export function ownerDetail(owner: MachineResourceOwner): OwnerDetail {
  const parts: Array<string> = [];
  if (owner.kind === "thread") {
    if (owner.projectTitle) parts.push(owner.projectTitle);
    if (owner.threadWorking !== undefined) parts.push(owner.threadWorking ? "working" : "idle");
    if (owner.detail) parts.push(owner.detail);
    else if (owner.shared && owner.sharedThreadIds && owner.sharedThreadIds.length > 1) {
      parts.push(`tabs of ${owner.sharedThreadIds.length} threads`);
    }
  } else if (owner.kind === "app" || owner.kind === "system") {
    parts.push("not started by Persi");
  } else if (owner.accountId !== undefined) {
    parts.push("another Persi account on this computer");
  } else if (owner.detail) {
    parts.push(owner.detail);
  }
  parts.push(`${owner.processCount} ${owner.processCount === 1 ? "process" : "processes"}`);
  const warnings: Array<string> = [];
  if (owner.flags.includes("hidden-preview")) warnings.push("Hidden preview tab still drawing");
  if (owner.flags.includes("paused-preview")) warnings.push("Preview paused");
  return { text: parts.join(" · "), warnings };
}

/** Thread owners with a single thread can be opened; a shared browser cannot. */
export function ownerThreadToOpen(owner: MachineResourceOwner): MachineResourceOwner["threadId"] {
  return owner.kind === "thread" && owner.threadId !== undefined ? owner.threadId : undefined;
}

// ---------------------------------------------------------------------------
// The pill

export type PillTone = "quiet" | "hot-persi" | "hot-other";

export interface PillState {
  readonly tone: PillTone;
  readonly text: string;
  readonly ariaLabel: string;
  readonly hotOwner: MachineResourceOwner | null;
  readonly cpu: Meter;
  readonly memory: Meter;
}

/** Null when there is nothing to show: no data, an unavailable sample or no machine size. */
export function pillState(summary: MachineResourceSummary | null): PillState | null {
  if (summary === null || summary.status !== "ok") return null;
  const { totals } = summary;
  if (!(totals.cpuCount > 0) || !(totals.memoryTotalBytes > 0)) return null;
  const cpu = meterFromTotals(summary, "cpu");
  const memory = meterFromTotals(summary, "memory");
  const metric = memoryMetricLabel(summary.memoryMetric);
  const hotOwner =
    summary.hotOwnerId === undefined
      ? null
      : (summary.topOwners.find((owner) => owner.id === summary.hotOwnerId) ?? null);
  if (hotOwner === null) {
    return {
      tone: "quiet",
      text: `${cpu.percent}% CPU · ${memory.percent}% RAM`,
      ariaLabel: `Machine resources: ${cpu.caption} busy, ${memory.caption} system RAM in use (${metric})`,
      hotOwner: null,
      cpu,
      memory,
    };
  }
  // The owner's share of the machine, like the quiet pill's "8% CPU": how much of the whole
  // machine it holds is what decides whether to stop it or move it. Cores stay in the name
  // a screen reader hears and in the popover.
  const share = shareText(hotOwner.cpuCores, "cpu", machineScale(totals));
  const persiOwned = hotOwner.kind === "thread" || hotOwner.kind === "persi";
  const label = shortOwnerLabel(hotOwner);
  return {
    tone: persiOwned ? "hot-persi" : "hot-other",
    text: persiOwned ? `${label} · ${share} CPU` : `${label} · ${share} CPU · not Persi`,
    ariaLabel: `Machine resources: ${ownerLabel(hotOwner)} uses ${formatCoresOf(hotOwner.cpuCores, totals.cpuCount)}, ${share}${persiOwned ? "" : ", not started by Persi"}`,
    hotOwner,
    cpu,
    memory,
  };
}

export function popoverHeader(
  machineName: string,
  totals: Pick<MachineResourceSummary["totals"], "cpuCount" | "memoryTotalBytes">,
): string {
  return `${machineName} · ${totals.cpuCount} cores · ${formatMemoryTotal(totals.memoryTotalBytes)} RAM`;
}

export function updatesEvery(intervalMs: number): string {
  const seconds = Math.max(1, Math.round(intervalMs / 1000));
  return `Updates every ${seconds} s`;
}

// ---------------------------------------------------------------------------
// Hover opens, a click pins, Escape or a click outside closes.

export interface PopoverPinState {
  readonly open: boolean;
  readonly pinned: boolean;
}

export const POPOVER_CLOSED: PopoverPinState = { open: false, pinned: false };

export function nextPopoverState(
  state: PopoverPinState,
  change: { readonly open: boolean; readonly reason: string },
): PopoverPinState {
  if (change.open) {
    return { open: true, pinned: state.pinned || change.reason === "trigger-press" };
  }
  if (change.reason === "trigger-press") {
    // A press on a popover the pointer opened pins it; a press on a pinned one closes it.
    return state.open && !state.pinned ? { open: true, pinned: true } : POPOVER_CLOSED;
  }
  // The pointer leaving does not close a pinned popover.
  if (state.pinned && change.reason === "trigger-hover") return state;
  return POPOVER_CLOSED;
}

// ---------------------------------------------------------------------------
// When to hold the stream

export function shouldSubscribeMachineResources(input: {
  readonly environmentId: string | null;
  readonly supported: boolean;
  readonly canReadDiagnostics: boolean;
  readonly visible: boolean;
}): boolean {
  return (
    input.environmentId !== null && input.supported && input.canReadDiagnostics && input.visible
  );
}

/** The hash the Overview leaderboard scrolls to. */
export const MACHINE_RESOURCES_ANCHOR = "machine-resources";

// ---------------------------------------------------------------------------
// The Overview leaderboard (1904 AC-10, AC-11, AC-12)

export type LeaderboardSort = "cpu" | "memory";
export type LeaderboardFilter = "all" | "thread" | "persi" | "other";

export const LEADERBOARD_FILTERS: ReadonlyArray<{
  readonly key: LeaderboardFilter;
  readonly label: string;
}> = [
  { key: "all", label: "All" },
  { key: "thread", label: "Persi tasks" },
  { key: "persi", label: "Persi app" },
  { key: "other", label: "Other apps" },
];

/** The meter series an owner kind is drawn in: colour follows the kind, never the rank. */
export function ownerSeries(kind: MachineResourceOwnerKind): Exclude<MeterSegmentKey, "free"> {
  return kind === "thread" ? "task" : kind === "persi" ? "app" : "other";
}

function matchesFilter(kind: MachineResourceOwnerKind, filter: LeaderboardFilter): boolean {
  if (filter === "all") return true;
  if (filter === "other") return kind === "app" || kind === "system";
  return kind === filter;
}

function sortValue(
  item: Pick<MachineResourceOwner, "cpuCores" | "memoryBytes">,
  sort: LeaderboardSort,
): number {
  return sort === "cpu" ? item.cpuCores : item.memoryBytes;
}

export interface LeaderboardRow {
  readonly owner: MachineResourceOwner;
  /** Share of the whole machine for the sorted resource, 0 to 1: the bar under the name. */
  readonly share: number;
  /** "69%" and "2%": the owner's share of the machine's CPU and of its RAM. */
  readonly cpuShare: string;
  readonly memoryShare: string;
  /** Over the hot threshold now, or flagged (a hidden preview still drawing). */
  readonly flagged: boolean;
}

/** One row per owner, filtered by kind and sorted by the chosen resource, then CPU. */
export function leaderboardRows(
  snapshot: Pick<MachineResourceSnapshot, "owners" | "hotOwnerId" | "totals">,
  sort: LeaderboardSort,
  filter: LeaderboardFilter,
): ReadonlyArray<LeaderboardRow> {
  const scale = machineScale(snapshot.totals);
  return snapshot.owners
    .filter((owner) => matchesFilter(owner.kind, filter))
    .toSorted(
      (left, right) =>
        sortValue(right, sort) - sortValue(left, sort) ||
        right.cpuCores - left.cpuCores ||
        left.id.localeCompare(right.id),
    )
    .map((owner) => ({
      owner,
      share: machineShare(sortValue(owner, sort), sort, scale) ?? 0,
      cpuShare: shareText(owner.cpuCores, "cpu", scale),
      memoryShare: shareText(owner.memoryBytes, "memory", scale),
      flagged: owner.id === snapshot.hotOwnerId || owner.flags.includes("hidden-preview"),
    }));
}

/** Each owner's listed processes, sorted like the table. */
export function processesByOwner(
  processes: ReadonlyArray<MachineResourceProcess>,
  sort: LeaderboardSort,
): ReadonlyMap<string, ReadonlyArray<MachineResourceProcess>> {
  const grouped = new Map<string, Array<MachineResourceProcess>>();
  for (const process of processes) {
    const list = grouped.get(process.ownerId);
    if (list === undefined) grouped.set(process.ownerId, [process]);
    else list.push(process);
  }
  for (const list of grouped.values()) {
    list.sort(
      (left, right) =>
        sortValue(right, sort) - sortValue(left, sort) ||
        right.cpuCores - left.cpuCores ||
        left.pid - right.pid,
    );
  }
  return grouped;
}

/** "2.2": the table's memory column is in GB with one decimal. */
export function formatGigabyteValue(bytes: number): string {
  return (Number.isFinite(bytes) && bytes > 0 ? bytes / GIB : 0).toFixed(1);
}

const MEMORY_FOOTNOTE: Record<ResourceMonitorMemoryMetric, string> = {
  footprint: "physical footprint, as in Activity Monitor",
  resident: "resident size",
  private: "private bytes",
};

/** The note under the table: what the CPU unit means and which memory figure this is. */
export function leaderboardFootnote(
  summary: Pick<MachineResourceSummary, "memoryMetric" | "totals">,
): string {
  const count = summary.totals.cpuCount;
  return `CPU is in cores: 1.0 means one core fully busy, of this machine's ${count}. RAM is ${MEMORY_FOOTNOTE[summary.memoryMetric]}. Each percent is a share of the whole machine: all ${count} cores, or all of its RAM.`;
}

/** "agent session · PID 14938". */
export function processDetail(process: MachineResourceProcess): string {
  const detail = process.detail?.trim();
  return detail ? `${detail} · PID ${process.pid}` : `PID ${process.pid}`;
}

export interface LeaderboardMachineState {
  readonly machineName: string;
  readonly connected: boolean;
  /** Null until the machine has sent its configuration. */
  readonly capability: boolean | null;
  readonly diagnosticsAccess: "granted" | "denied" | "signed-out" | "unknown";
  readonly error: string | null;
  readonly summary: Pick<MachineResourceSummary, "status" | "reason"> | null;
}

/**
 * Why there is no table, as one plain sentence (AC-11), or null when the data is
 * there. Never an empty table: every case that has no rows says which and why.
 */
export function leaderboardNotice(state: LeaderboardMachineState): string | null {
  const name = state.machineName;
  if (!state.connected) {
    return `${name} is not connected, so its resources cannot be read. They appear here when it reconnects.`;
  }
  if (state.capability === null) return `Reading ${name}…`;
  if (!state.capability) {
    return `${name} runs an older version of Persi that does not report its resources. Update it to see them here.`;
  }
  if (state.diagnosticsAccess === "signed-out") {
    return `This window is signed out of ${name}. Sign in again to see its resources.`;
  }
  if (state.diagnosticsAccess === "denied") {
    return `This window may not read ${name}'s diagnostics, so its resources are hidden. The machine's owner can grant diagnostics access.`;
  }
  if (state.diagnosticsAccess === "unknown") return `Reading ${name}…`;
  if (state.summary === null && state.error !== null) {
    return `${name} stopped sending its resources: ${state.error}`;
  }
  if (state.summary === null) return `Reading ${name}…`;
  if (state.summary.status === "unavailable") {
    const reason = state.summary.reason?.trim();
    return reason
      ? `${name} cannot read its resources right now: ${reason}`
      : `${name} cannot read its resources right now. Persi tries again on the next sample.`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Owner actions (AC-12, AC-15)

export interface OwnerActionItem {
  /** Unique within the owner. */
  readonly key: string;
  readonly action: MachineResourceAction;
  readonly label: string;
  /** Plain words for the confirmation; null runs at once (Open thread, Resume). */
  readonly confirm: string | null;
  readonly confirmLabel: string;
  readonly primary: boolean;
  readonly terminalId?: string;
  readonly previewTabId?: MachineResourceProcess["previewTabId"];
}

const quoted = (text: string) => `“${text}”`;

/**
 * The buttons under an owner: only the actions the server listed for it, never
 * any for the Persi app, other apps or the system. `canAct` false keeps only
 * Open thread, which changes nothing.
 */
export function ownerActionItems(
  owner: MachineResourceOwner,
  processes: ReadonlyArray<MachineResourceProcess>,
  canAct: boolean,
): ReadonlyArray<OwnerActionItem> {
  if (owner.kind !== "thread") return [];
  const listed = new Set(owner.actions);
  const thread = quoted(ownerLabel(owner));
  const items: Array<OwnerActionItem> = [];
  const hiddenPreview = owner.flags.includes("hidden-preview");
  // A shared browser never receives a command. Its expanded row renders the participating
  // threads' own preview controls, including for a thread with no listed process.
  if (owner.threadId === undefined) return [];
  const previewItem = (
    action: "close-preview" | "pause-preview" | "resume-preview",
  ): ReadonlyArray<OwnerActionItem> => {
    const base =
      action === "close-preview"
        ? {
            label: "Close preview",
            confirmLabel: "Close preview",
            confirm: (target: string) =>
              `Close the preview tabs of ${target}? The page stops and its memory is freed. The thread keeps running.`,
          }
        : action === "pause-preview"
          ? {
              label: "Pause preview",
              confirmLabel: "Pause preview",
              confirm: (target: string) =>
                `Pause the preview tabs of ${target}? The page stops running and keeps its memory. Resume it, or use the tab, to start it again.`,
            }
          : { label: "Resume preview", confirmLabel: "Resume", confirm: null };
    return [
      {
        key: action,
        action,
        label: base.label,
        confirm: base.confirm === null ? null : base.confirm(thread),
        confirmLabel: base.confirmLabel,
        primary: action === "close-preview" && hiddenPreview,
      },
    ];
  };
  if (canAct && listed.has("close-preview")) items.push(...previewItem("close-preview"));
  if (canAct && listed.has("pause-preview")) items.push(...previewItem("pause-preview"));
  if (canAct && listed.has("resume-preview")) items.push(...previewItem("resume-preview"));
  if (canAct && listed.has("stop-thread") && owner.threadId !== undefined) {
    items.push({
      key: "stop-thread",
      action: "stop-thread",
      label: "Stop thread",
      confirm: `Stop ${thread}? Its current turn ends now. The thread and its files stay.`,
      confirmLabel: "Stop thread",
      primary: false,
    });
  }
  if (canAct && listed.has("close-terminal")) {
    const seen = new Set<string>();
    const terminals = processes.filter((process) => {
      if (process.role !== "terminal" || process.terminalId === undefined) return false;
      if (seen.has(process.terminalId)) return false;
      seen.add(process.terminalId);
      return true;
    });
    for (const terminal of terminals) {
      const name = terminals.length > 1 ? ` ${terminal.name} (PID ${terminal.pid})` : "";
      items.push({
        key: `close-terminal:${terminal.terminalId}`,
        action: "close-terminal",
        label: `Close terminal${name}`,
        confirm: `Close the terminal ${quoted(terminal.name)} of ${thread}? Whatever runs in it stops. The thread keeps running.`,
        confirmLabel: "Close terminal",
        primary: false,
        ...(terminal.terminalId === undefined ? {} : { terminalId: terminal.terminalId }),
      });
    }
  }
  if (listed.has("open-thread") && ownerThreadToOpen(owner) !== undefined) {
    items.push({
      key: "open-thread",
      action: "open-thread",
      label: "Open thread",
      confirm: null,
      confirmLabel: "Open thread",
      primary: false,
    });
  }
  return items;
}

// ---------------------------------------------------------------------------
// Live Processes "By work" (1920): owners grouped the way the sidebar lists work

/** Where a thread's project sits in the sidebar. */
export type ThreadPlace =
  | { readonly kind: "project"; readonly key: string; readonly label: string }
  | { readonly kind: "chats" }
  | { readonly kind: "assistant" };

export type WorkGroupKind =
  | "project"
  | "chats"
  | "assistant"
  | "other-threads"
  | "shared"
  | "persi"
  | "accounts"
  | "apps"
  | "system";

export interface WorkGroup {
  readonly key: string;
  readonly kind: WorkGroupKind;
  readonly label: string;
  readonly cpuCores: number;
  readonly memoryBytes: number;
  readonly processCount: number;
  /** Threads in the group with a turn running now. */
  readonly workingCount: number;
  /** Sorted by CPU, then memory. */
  readonly owners: ReadonlyArray<MachineResourceOwner>;
}

const FIXED_GROUP_LABEL: Record<Exclude<WorkGroupKind, "project">, string> = {
  chats: "Chats",
  assistant: "Personal assistant",
  "other-threads": "Other threads",
  shared: "Shared by several threads",
  persi: "Persi app",
  accounts: "Other Persi accounts",
  apps: "Other apps",
  // Fallback only: the server names the system owner for its OS ("macOS and other users").
  system: "System and other users",
};

const FIXED_GROUP_ORDER: ReadonlyArray<Exclude<WorkGroupKind, "project">> = [
  "chats",
  "assistant",
  "other-threads",
  "shared",
  "persi",
  "accounts",
  "apps",
  "system",
];

function byUsage(
  left: Pick<MachineResourceOwner, "cpuCores" | "memoryBytes">,
  right: Pick<MachineResourceOwner, "cpuCores" | "memoryBytes">,
): number {
  return right.cpuCores - left.cpuCores || right.memoryBytes - left.memoryBytes;
}

/**
 * Every owner in exactly one group: projects (busiest first), then chats, the personal
 * assistant, threads this window cannot place, browsers several threads share, the Persi
 * app, other Persi accounts on this computer, other apps and the system. A group's figures are the sum of its owners, which the
 * server already counts once each, never of processes (the process list is capped) and
 * never of shared owners split across threads. Empty groups are left out.
 */
export function workGroups(
  owners: ReadonlyArray<MachineResourceOwner>,
  placeOf: (projectId: string) => ThreadPlace | undefined,
): ReadonlyArray<WorkGroup> {
  const buckets = new Map<
    string,
    { kind: WorkGroupKind; label: string; owners: MachineResourceOwner[] }
  >();
  const add = (key: string, kind: WorkGroupKind, label: string, owner: MachineResourceOwner) => {
    const bucket = buckets.get(key);
    if (bucket) bucket.owners.push(owner);
    else buckets.set(key, { kind, label, owners: [owner] });
  };
  for (const owner of owners) {
    if (owner.accountId !== undefined)
      add("accounts", "accounts", FIXED_GROUP_LABEL.accounts, owner);
    else if (owner.kind === "persi") add("persi", "persi", FIXED_GROUP_LABEL.persi, owner);
    else if (owner.kind === "app") add("apps", "apps", FIXED_GROUP_LABEL.apps, owner);
    else if (owner.kind === "system")
      add("system", "system", owner.label || FIXED_GROUP_LABEL.system, owner);
    else if (owner.shared === true || owner.sharedThreadIds !== undefined)
      add("shared", "shared", FIXED_GROUP_LABEL.shared, owner);
    else {
      const place = owner.projectId === undefined ? undefined : placeOf(owner.projectId);
      if (place?.kind === "project") add(`project:${place.key}`, "project", place.label, owner);
      else if (place !== undefined)
        add(place.kind, place.kind, FIXED_GROUP_LABEL[place.kind], owner);
      else add("other-threads", "other-threads", FIXED_GROUP_LABEL["other-threads"], owner);
    }
  }
  const groups = [...buckets.entries()].map(([key, bucket]) => ({
    key,
    kind: bucket.kind,
    label: bucket.label,
    cpuCores: bucket.owners.reduce((sum, owner) => sum + owner.cpuCores, 0),
    memoryBytes: bucket.owners.reduce((sum, owner) => sum + owner.memoryBytes, 0),
    processCount: bucket.owners.reduce((sum, owner) => sum + owner.processCount, 0),
    workingCount: bucket.owners.filter((owner) => owner.threadWorking === true).length,
    owners: bucket.owners.toSorted(byUsage),
  }));
  const projects = groups
    .filter((group) => group.kind === "project")
    .toSorted((left, right) => byUsage(left, right) || left.label.localeCompare(right.label));
  const fixed = FIXED_GROUP_ORDER.flatMap((kind) => groups.filter((group) => group.kind === kind));
  return [...projects, ...fixed];
}

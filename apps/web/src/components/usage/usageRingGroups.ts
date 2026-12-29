/**
 * How one account's windows are laid out as rings. A provider that meters a
 * model group twice (Antigravity's "Gemini Models" has a 5-hour and a weekly
 * bucket) puts the group on both windows, so a ring named by its group alone
 * would repeat. The buckets of a group are drawn under the group's name and
 * each ring is named by its own window; every other ring keeps its name.
 *
 * @module usageRingGroups
 */
import type { ServerProviderUsageWindow } from "@specweave-studio/contracts";
import { windowTitle } from "@specweave-studio/shared/usageWindows";

type RingWindow = Pick<
  ServerProviderUsageWindow,
  "id" | "kind" | "label" | "modelScope" | "windowDurationMins"
>;

export interface RingGroup<W extends RingWindow> {
  /** The model group these rings share; null for rings that stand alone. */
  readonly scope: string | null;
  readonly rings: ReadonlyArray<{ readonly window: W; readonly label: string }>;
}

/** "Session", "Weekly", "Fable": a window alone in its group is named by the group. */
function loneLabel(window: RingWindow): string {
  return window.modelScope ?? window.label;
}

/** `Gemini Models: Weekly` under the heading `Gemini Models` reads `Weekly`. */
function labelWithinGroup(window: RingWindow, scope: string): string {
  const prefix = `${scope}: `;
  const rest = window.label.startsWith(prefix) ? window.label.slice(prefix.length) : window.label;
  return windowTitle({
    id: window.id,
    label: rest.trim() || window.label,
    windowDurationMins: window.windowDurationMins,
  });
}

/**
 * The rings of one card, in the order given: first the windows that stand
 * alone, then one group per model group that is metered in buckets. A label
 * that would still repeat inside a group gains its place.
 */
export function ringGroups<W extends RingWindow>(
  windows: ReadonlyArray<W>,
): ReadonlyArray<RingGroup<W>> {
  const byScope = new Map<string, W[]>();
  for (const window of windows) {
    const scope = window.modelScope?.trim();
    if (!scope) continue;
    byScope.set(scope, [...(byScope.get(scope) ?? []), window]);
  }
  // A window labelled `<group>: <bucket>` is one bucket of its group even when
  // the others report nothing right now, so the ring still says which.
  const shared = new Map(
    [...byScope].filter(
      ([scope, members]) =>
        members.length > 1 || members.some((window) => window.label.startsWith(`${scope}: `)),
    ),
  );
  const alone = windows.filter((window) => !shared.has(window.modelScope?.trim() ?? ""));
  const groups: RingGroup<W>[] = [];
  if (alone.length > 0) {
    groups.push({
      scope: null,
      rings: distinct(alone.map((window) => ({ window, label: loneLabel(window) }))),
    });
  }
  for (const [scope, members] of shared) {
    groups.push({
      scope,
      rings: distinct(
        members.map((window) => ({ window, label: labelWithinGroup(window, scope) })),
      ),
    });
  }
  return groups;
}

/** Two rings that still share a name are told apart by their place: `Weekly`, `Weekly 2`. */
function distinct<R extends { readonly label: string }>(rings: ReadonlyArray<R>): R[] {
  // A made-up name is never one another ring carries or one already given out.
  const own = new Set(rings.map((ring) => ring.label));
  const taken = new Set<string>();
  return rings.map((ring) => {
    let label = ring.label;
    for (let place = 2; taken.has(label); place += 1) {
      const next = `${ring.label} ${place}`;
      if (!own.has(next) && !taken.has(next)) label = next;
    }
    taken.add(label);
    return label === ring.label ? ring : { ...ring, label };
  });
}

/** What the reading history keeps of a window: its kind and id, no name. */
interface RememberedWindow {
  readonly kind: string;
  readonly id: string;
}

const KIND_MINUTES: Readonly<Record<string, number>> = { session: 300, weekly: 10_080 };

function decoded(part: string): string | null {
  try {
    return decodeURIComponent(part).trim() || null;
  } catch {
    return null;
  }
}

/**
 * A window of an account nothing reports now, named as its live card named
 * it, so `ringGroups` lays both out the same. Antigravity's window id is its
 * model group and bucket name (`Gemini%20Models/Weekly%20limit%20remaining`),
 * which gives the group back. Any other window is named by its kind.
 */
export function rememberedRingWindow<W extends RememberedWindow>(
  driver: string,
  window: W,
): W & RingWindow {
  const [group, name] =
    driver === "antigravity" && window.id.includes("/")
      ? window.id.split("/").map(decoded)
      : [null, null];
  if (group && name) {
    const short = name.replace(/\s+limit remaining$/iu, "").trim() || name;
    const minutes = KIND_MINUTES[window.kind];
    return {
      ...window,
      kind: window.kind as RingWindow["kind"],
      modelScope: group,
      label: `${group}: ${short}`,
      ...(minutes === undefined ? {} : { windowDurationMins: minutes }),
    };
  }
  return {
    ...window,
    kind: window.kind as RingWindow["kind"],
    label: window.id.startsWith("seven_day_")
      ? "Model weekly"
      : window.kind === "session"
        ? "Session"
        : "Weekly",
  };
}

/**
 * `Gemini Models: weekly` as its group and the name within it, for a label
 * that must keep the name visible when the column is narrow.
 */
export function splitWindowTitle(title: string): {
  readonly group: string | null;
  readonly name: string;
} {
  const colon = title.indexOf(": ");
  const group = colon > 0 ? title.slice(0, colon).trim() : "";
  const name = colon > 0 ? title.slice(colon + 2).trim() : "";
  return group && name ? { group, name } : { group: null, name: title };
}

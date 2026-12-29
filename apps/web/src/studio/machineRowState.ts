/**
 * What one row of the machine menu says about a machine that has the project. A row has
 * exactly one state, the first that matches, and may carry notes. It never shows a role:
 * every machine that has the project runs its own coordinator, so the rows are equals.
 * Kept free of UI imports so the menu, the fixtures and tests share one rule.
 *
 * @module machineRowState
 */

/** Words on a row: an English phrase and its `{slot}` values, translated where shown. */
export interface MachineRowText {
  readonly text: string;
  readonly values?: Readonly<Record<string, string>>;
}

/**
 * What a machine is to the project: `linked` for a machine of this project, `independent`
 * for the same repository added there on its own (`orchestratorCopies`), or `single` for a
 * project that is on one machine only.
 */
export type MachineRowRole = "linked" | "independent" | "single";

/**
 * Whether this window can show the machine. open: connected. offline: not connected now,
 * but this window holds what the machine last had. never-opened: the project lists the
 * machine and this window has never loaded it. refused: the machine refuses this window
 * (the connection stopped for good, or this build cannot talk to it).
 */
export type MachineReach = "open" | "offline" | "never-opened" | "refused";

export type MachineRowKind = "cannot-open" | "separate" | "plain";

/**
 * One repository as `projectSync.status` gives it. Everything after `unread` is absent from
 * a machine on an older version; the rules below then say less, never something else.
 */
export interface MachineSyncRepository {
  /** Its place in the project folder with `/` separators; "." is the folder itself. */
  readonly path: string;
  readonly branch?: string | null | undefined;
  readonly head: string | null;
  readonly clean: boolean;
  /** The machine could not read this checkout. */
  readonly unread?: boolean | undefined;
  /** Changed and untracked files; `clean` is this being 0. */
  readonly uncommitted?: number | undefined;
  /** The branch's upstream on `origin`, null when it has none there. */
  readonly upstream?: string | null | undefined;
  /** Commits the branch has that its upstream, as last fetched, lacks. */
  readonly ahead?: number | undefined;
  /** Commits the upstream, as last fetched, has that the branch lacks. */
  readonly behind?: number | undefined;
  /** Whether the checked-out branch is `origin`'s default one. */
  readonly defaultBranch?: boolean | undefined;
}

/**
 * What `projectSync.status` says of a project on one machine: per repository its branch,
 * its checked-out commit and its uncommitted files. A local Git read, no network.
 */
export interface MachineSyncStatus {
  readonly repositories: ReadonlyArray<MachineSyncRepository>;
  /** The folder could not be scanned in full, so repositories may be missing from the list. */
  readonly scanLimited: boolean;
}

/**
 * Words whose slots may hold words of their own: each part is translated first, then put
 * in its slot of `text`, beside the plain `values`.
 */
export interface MachineSyncText extends MachineRowText {
  readonly parts?: Readonly<Record<string, MachineSyncText>>;
}

/**
 * The one sync fact of a row: how that machine's repositories compare with the machine
 * shown. `limited` is the only tone that warns: a scan stopped at the project folder.
 */
export interface MachineSyncFact extends MachineSyncText {
  readonly tone: "same" | "differs" | "limited" | "unknown";
  /**
   * One line per repository and what it is on that machine, for the chip's tooltip. Absent
   * when the two machines could not be compared.
   */
  readonly repositories?: readonly MachineSyncText[];
}

/** Puts sync words into a sentence with `translate`, the parts first. */
export function machineSyncWords(
  words: MachineSyncText,
  translate: (text: string, values?: Readonly<Record<string, string>>) => string,
): string {
  const filled: Record<string, string> = { ...words.values };
  for (const [slot, part] of Object.entries(words.parts ?? {}))
    filled[slot] = machineSyncWords(part, translate);
  return translate(words.text, filled);
}

/** Uncommitted files in words: how many when that is known, else that there are some. */
export function uncommittedFilesText(count: number | null): MachineRowText {
  if (count === null) return { text: "Uncommitted files" };
  return count === 1
    ? { text: "1 uncommitted file" }
    : { text: "{n} uncommitted files", values: { n: String(count) } };
}

/**
 * A repository's uncommitted files: 0 when there are none or it was not read, null when
 * there are some and a machine on an older version did not say how many.
 */
function uncommittedOf(item: MachineSyncRepository): number | null {
  if (item.unread === true) return 0;
  if (item.uncommitted !== undefined) return item.uncommitted;
  return item.clean ? 0 : null;
}

/**
 * The uncommitted files of a machine over all its repositories: null when it has none or
 * its status is not known; a null count when a machine on an older version did not say
 * how many.
 */
export function machineUncommitted(
  status: MachineSyncStatus | null,
): { readonly count: number | null } | null {
  if (!status) return null;
  let count: number | null = 0;
  let any = false;
  for (const item of status.repositories) {
    const files = uncommittedOf(item);
    if (files === 0) continue;
    any = true;
    count = files === null || count === null ? null : count + files;
  }
  return any ? { count } : null;
}

/** A repository's name in a line: its last folder, or its whole path where two share it. */
function repositoryNames(paths: readonly string[]): Map<string, string> {
  const last = (path: string) => {
    const parts = path.split("/").filter((part) => part.length > 0);
    return parts[parts.length - 1] ?? path;
  };
  const seen = new Map<string, number>();
  for (const path of paths) seen.set(last(path), (seen.get(last(path)) ?? 0) + 1);
  return new Map(
    paths.map((path) => [path, (seen.get(last(path)) ?? 0) > 1 ? path : last(path)] as const),
  );
}

/**
 * Compares, repository by repository, a machine with the machine shown. A repository
 * differs only when one of them lacks it, both are on named branches that differ, or the
 * commits differ (or one cannot be named). Uncommitted files belong to the machine that
 * has them: the other machine's are named on its row, the shown machine's never mark
 * another row (they are a note on its own row, `machineUncommitted`).
 *
 * The chip, the first that matches: no status for both, "Not checked yet"; a repository
 * either could not read, "Could not compare"; either scan stopped at the project folder,
 * "Only the project folder was checked", the one warning; several repositories differ,
 * "{k} of {n}"; one differs, or only one carries the other machine's uncommitted files,
 * its name and what it is (the words alone in a project of one repository, so never
 * "1 of 1"); several carry uncommitted files, their sum; else "Same as {shown}", or "Same
 * commits as {shown}" while the machine shown has uncommitted files.
 * `asOf` is set when a status is not a current one: the chip then says its time.
 */
export function machineSyncFact(input: {
  readonly shown: MachineSyncStatus | null;
  readonly other: MachineSyncStatus | null;
  /** The machine shown, as the menu names it. */
  readonly shownName: string;
  /** The machine of the row, as the menu names it. */
  readonly otherName: string;
  readonly asOf?: string | null;
}): MachineSyncFact {
  const { shown, other } = input;
  if (!shown || !other) return { tone: "unknown", text: "Not checked yet" };
  // What a machine could not read is no difference and no sameness: it is not known.
  if ([...shown.repositories, ...other.repositories].some((item) => item.unread === true))
    return { tone: "unknown", text: "Could not compare: a repository could not be read" };
  const here = new Map(shown.repositories.map((item) => [item.path, item]));
  const there = new Map(other.repositories.map((item) => [item.path, item]));
  const paths = [...new Set([...here.keys(), ...there.keys()])].sort((a, b) =>
    a === "." ? -1 : b === "." ? 1 : a < b ? -1 : a > b ? 1 : 0,
  );
  if (paths.length === 0) return { tone: "unknown", text: "Not checked yet" };
  const names = repositoryNames(paths);
  const line = (path: string, difference: MachineSyncText): MachineSyncText =>
    path === "."
      ? {
          text: "{repository}: {difference}",
          parts: { repository: { text: "Project folder" }, difference },
        }
      : {
          text: "{repository}: {difference}",
          values: { repository: names.get(path) ?? path },
          parts: { difference },
        };
  const lines: MachineSyncText[] = [];
  const differing: Array<{ readonly path: string; readonly difference: MachineRowText }> = [];
  const dirty: Array<{ readonly path: string; readonly count: number | null }> = [];
  for (const path of paths) {
    const a = here.get(path);
    const b = there.get(path);
    if (!a || !b) {
      // A scan that stopped early may have missed it: that is no finding.
      if ((!a && shown.scanLimited) || (!b && other.scanLimited)) continue;
      const difference = {
        text: "Only on {machine}",
        values: { machine: a ? input.shownName : input.otherName },
      };
      differing.push({ path, difference });
      lines.push(line(path, difference));
      continue;
    }
    const difference: MachineRowText | null =
      // Null is a detached HEAD, which is another branch than any named one. Undefined is
      // a status from before branches were sent, which says nothing.
      a.branch !== undefined && b.branch !== undefined && a.branch !== b.branch
        ? { text: "Other branch" }
        : a.head === null || a.head !== b.head
          ? { text: "Other commit" }
          : null;
    if (difference) {
      differing.push({ path, difference });
      lines.push(line(path, difference));
      // How far the other machine is behind its own upstream, as it last fetched.
      if (difference.text === "Other commit" && b.behind !== undefined && b.behind > 0)
        lines.push(
          line(
            path,
            b.behind === 1
              ? { text: "1 commit behind origin" }
              : { text: "{n} commits behind origin", values: { n: String(b.behind) } },
          ),
        );
    }
    const files = uncommittedOf(b);
    if (files !== 0) {
      dirty.push({ path, count: files });
      lines.push(line(path, uncommittedFilesText(files)));
    }
    if (!difference && files === 0) lines.push(line(path, { text: "Same commit" }));
  }
  // In a project of one repository its name says nothing: the words stand alone.
  const named = (path: string, difference: MachineSyncText) =>
    paths.length === 1 ? difference : line(path, difference);
  const [firstDiffering] = differing;
  const [firstDirty] = dirty;
  const summary: { readonly tone: MachineSyncFact["tone"]; readonly words: MachineSyncText } =
    shown.scanLimited || other.scanLimited
      ? { tone: "limited", words: { text: "Only the project folder was checked" } }
      : differing.length > 1
        ? {
            tone: "differs",
            words: {
              text: "{k} of {n} repositories differ",
              values: { k: String(differing.length), n: String(paths.length) },
            },
          }
        : firstDiffering
          ? { tone: "differs", words: named(firstDiffering.path, firstDiffering.difference) }
          : dirty.length > 1
            ? {
                tone: "differs",
                words: uncommittedFilesText(
                  dirty.some((item) => item.count === null)
                    ? null
                    : dirty.reduce((sum, item) => sum + (item.count ?? 0), 0),
                ),
              }
            : firstDirty
              ? {
                  tone: "differs",
                  words: named(firstDirty.path, uncommittedFilesText(firstDirty.count)),
                }
              : {
                  tone: "same",
                  words: machineUncommitted(shown)
                    ? { text: "Same commits as {shown}", values: { shown: input.shownName } }
                    : { text: "Same as {shown}", values: { shown: input.shownName } },
                };
  const asOf = input.asOf ?? null;
  const words: MachineSyncText = asOf
    ? { text: "{fact} · as of {time}", values: { time: asOf }, parts: { fact: summary.words } }
    : summary.words;
  return { ...words, tone: summary.tone, repositories: lines };
}

export interface MachineRowState {
  readonly kind: MachineRowKind;
  /** False only for a machine this window cannot open: the row is greyed. */
  readonly pressable: boolean;
  /** The row's one state in words; null for a machine with nothing to say. */
  readonly label: MachineRowText | null;
  /** The one step on the row: connect the machine. */
  readonly action: "connect" | null;
  /**
   * Notes on a pressable row, in the order they are shown: offline, needs update, and on
   * the machine shown its own uncommitted files.
   */
  readonly notes: readonly MachineRowText[];
  /**
   * The row's sync fact; null for the machine shown, for a machine this window cannot open
   * and wherever the caller passes none.
   */
  readonly sync: MachineSyncFact | null;
  /** The machine this window is served by: its row says "this window" (1427). */
  readonly window?: true;
}

export interface MachineRowInput {
  /** The machine's name as the menu shows it. */
  readonly machine: string;
  readonly role: MachineRowRole;
  readonly reach: MachineReach;
  /** When this window last saw an offline machine, in words ("2h ago"); null when unknown. */
  readonly lastSeen?: string | null;
  /** The sync fact of a row for another machine than the one shown. */
  readonly sync?: MachineSyncFact | null;
  /**
   * The machine shown has uncommitted files (`machineUncommitted`): its own row notes them,
   * with how many when known. They are never a difference on another machine's row.
   */
  readonly uncommitted?: { readonly count: number | null } | null;
  /**
   * The machine's app answered that it does not know Sync: it is from before it. Its
   * version when the window knows it.
   */
  readonly needsUpdate?: { readonly version: string | null } | null;
  /** This window is served by the machine. */
  readonly window?: boolean;
  /**
   * Why this window cannot open the machine, or what it waits for (`machineRowReason`):
   * the label of a row it cannot open, the first note of an offline row.
   */
  readonly reason?: MachineRowText | null;
}

/** The row for one machine: the first state that matches, then its notes. */
export function machineRowState(input: MachineRowInput): MachineRowState {
  if (input.reach === "never-opened" || input.reach === "refused")
    return {
      kind: "cannot-open",
      pressable: false,
      label: input.reason ?? {
        text: "This window cannot open {machine}",
        values: { machine: input.machine },
      },
      action: "connect",
      notes: [],
      sync: null,
    };
  const notes: MachineRowText[] = [];
  if (input.reach === "offline" && input.reason) notes.push(input.reason);
  if (input.reach === "offline")
    notes.push(
      input.lastSeen
        ? { text: "Offline · last seen {time}", values: { time: input.lastSeen } }
        : { text: "Offline" },
    );
  if (input.needsUpdate)
    notes.push(
      input.needsUpdate.version
        ? { text: "Needs update · {version}", values: { version: input.needsUpdate.version } }
        : { text: "Needs update" },
    );
  if (input.uncommitted) notes.push(uncommittedFilesText(input.uncommitted.count));
  const row = (
    kind: MachineRowKind,
    label: MachineRowText | null,
    action: MachineRowState["action"] = null,
  ): MachineRowState => ({
    kind,
    pressable: true,
    label,
    action,
    notes,
    sync: input.sync ?? null,
    ...(input.window === true ? { window: true as const } : {}),
  });
  switch (input.role) {
    case "independent":
      return row("separate", { text: "Separate project" });
    case "linked":
    case "single":
      return row("plain", null);
  }
}

/**
 * The window's reach of a machine that has a row, from its connection: a machine whose
 * connection stopped for good or that this build cannot talk to refuses this window; any
 * other machine that is not connected is offline and opens what this window last saved.
 */
export function machineReach(
  connection: { readonly phase: string } | null | undefined,
): MachineReach {
  if (!connection) return "never-opened";
  if (connection.phase === "error" || connection.phase === "unsupported") return "refused";
  return connection.phase === "connected" ? "open" : "offline";
}

/** The words a row uses to say why it cannot open a machine; each is in every phrase catalog. */
export const MACHINE_ROW_REASONS = {
  connecting: "Connecting to {machine}…",
  failed: "Could not connect to {machine}. Choose Connect… to try again.",
  approval: "Waiting for approval: type {code} on {machine} or on a device it allows",
  relayOffline: "{machine} is offline on Persi",
  pressConnect: "Choose Connect… to open {machine}",
  signIn: "Sign in to Persi on this device to open {machine}",
} as const;

/**
 * What Persi says of the machine for this device: `online` or `offline` when
 * its account lists the machine, `signed-out` when this device lists no machine there,
 * `unknown` while it looks or when the account does not list the machine.
 */
export type MachineRelayState = "online" | "offline" | "signed-out" | "unknown";

/**
 * Why a row cannot open its machine, in words a phone can act on (1517): the device waits
 * for approval there (with the code to type), it is connecting, the last try failed, the
 * machine is offline on Connect, Connect… opens it, or this device must sign in to Connect.
 * An offline row only says it waits for approval; null leaves the row as it was.
 */
export function machineRowReason(input: {
  readonly machine: string;
  readonly reach: MachineReach;
  /** The code the machine waits for, when it holds this device for approval. */
  readonly approvalCode?: string | null;
  readonly connecting?: boolean;
  readonly failed?: boolean;
  readonly relay: MachineRelayState;
}): MachineRowText | null {
  const machine = { machine: input.machine };
  if (input.reach === "open") return null;
  if (input.approvalCode)
    return { text: MACHINE_ROW_REASONS.approval, values: { ...machine, code: input.approvalCode } };
  if (input.reach === "offline") return null;
  if (input.connecting) return { text: MACHINE_ROW_REASONS.connecting, values: machine };
  if (input.failed) return { text: MACHINE_ROW_REASONS.failed, values: machine };
  switch (input.relay) {
    case "offline":
      return { text: MACHINE_ROW_REASONS.relayOffline, values: machine };
    case "online":
      return { text: MACHINE_ROW_REASONS.pressConnect, values: machine };
    case "signed-out":
      return { text: MACHINE_ROW_REASONS.signIn, values: machine };
    case "unknown":
      return null;
  }
}

/**
 * What a list says about each of its threads from the threads around it: how many subagents
 * work below it, what its children do, what it waits on. An update replaces one thread of
 * thousands where it stands, so an answer is kept with the places it was read from and made
 * again only once one of those threads was replaced.
 */
import type { EnvironmentThreadShell } from "./models.ts";

type Shell = EnvironmentThreadShell;

const threadKeys = new WeakMap<Shell, string>();
/** `environmentId:threadId`, made once per shell: a kept string also keeps its hash. */
export function threadKeyOf(thread: Shell): string {
  let key = threadKeys.get(thread);
  if (key === undefined) threadKeys.set(thread, (key = `${thread.environmentId}:${thread.id}`));
  return key;
}

const parentKeys = new WeakMap<Shell, string>();
/** The key of the thread a subagent belongs to; call it only for a shell that has a parent. */
function parentKeyOf(thread: Shell): string {
  let key = parentKeys.get(thread);
  if (key === undefined)
    parentKeys.set(thread, (key = `${thread.environmentId}:${thread.lineage.parentThreadId}`));
  return key;
}

/**
 * Whether a thread is shown inside the one that started it. A coordinator's own worker is a
 * thread of the project; an advisor stays inside its caller, even a coordinator's.
 */
export function isShownInsideParent(shell: Shell, coordinatorIds: ReadonlySet<string>): boolean {
  const parent = shell.lineage?.parentThreadId ?? null;
  if (parent === null) return false;
  if (shell.source?.purpose === "advisor") return true;
  if (shell.lineage?.relationshipToParent !== "subagent") return false;
  return !parent.startsWith("project-coordinator:") && !coordinatorIds.has(parent);
}

/**
 * Where an update replaced threads in a list whose threads all kept their place. Null when
 * one came, went or moved: then nothing kept by place holds any more.
 */
export function replacedPlaces<
  T extends { readonly id: string; readonly environmentId?: string | undefined },
>(before: readonly T[], after: readonly T[]): readonly number[] | null {
  if (before.length !== after.length) return null;
  const places: number[] = [];
  for (let place = 0; place < after.length; place += 1) {
    const was = before[place]!;
    const now = after[place]!;
    if (was === now) continue;
    if (was.id !== now.id || was.environmentId !== now.environmentId) return null;
    places.push(place);
  }
  return places;
}

export interface ThreadAnswersInput {
  /** The threads the list shows; each gets an answer. */
  readonly threads: readonly Shell[];
  /** Every loaded thread, subagents included. */
  readonly shells: readonly Shell[];
  readonly coordinatorIds: ReadonlySet<string>;
  readonly unreachable: ReadonlySet<string> | undefined;
  readonly nowMs: number;
}

/** The threads around a listed one. An answer depends on every thread it was handed. */
export interface ThreadsAround {
  /** The threads shown inside a thread, in list order. */
  readonly childrenOf: (threadKey: string) => readonly Shell[];
  /** The loaded shell of a thread that has others inside it. */
  readonly parentShell: (threadKey: string) => Shell | undefined;
  /** A thread another one names: the one on its machine, else the only one with that id. */
  readonly peerOf: (from: Shell, threadId: string) => Shell | undefined;
}

type Places = ReadonlyMap<string, number>;
interface PlaceIndex {
  readonly children: ReadonlyMap<string, readonly number[]>;
  /** Made when the first answer asks: few read a parent's shell or name a peer. */
  parents?: Places;
  peers?: { readonly byKey: Places; readonly byId: ReadonlyMap<string, number | null> };
}

const NO_SHELLS: readonly Shell[] = [];
const NO_IDS: ReadonlySet<string> = new Set();

function indexChildren({ shells, coordinatorIds }: ThreadAnswersInput): PlaceIndex {
  const children = new Map<string, number[]>();
  shells.forEach((shell, place) => {
    if (shell.deletedAt !== null || !isShownInsideParent(shell, coordinatorIds)) return;
    const key = parentKeyOf(shell);
    const places = children.get(key);
    if (places) places.push(place);
    else children.set(key, [place]);
  });
  return { children };
}

function indexParents(shells: readonly Shell[], { children }: PlaceIndex): Places {
  const parents = new Map<string, number>();
  shells.forEach((shell, place) => {
    const key = threadKeyOf(shell);
    if (children.has(key)) parents.set(key, place);
  });
  return parents;
}

function indexPeers(shells: readonly Shell[]): NonNullable<PlaceIndex["peers"]> {
  const byKey = new Map<string, number>();
  const byId = new Map<string, number | null>();
  shells.forEach((shell, place) => {
    if (shell.deletedAt !== null) return;
    byKey.set(threadKeyOf(shell), place);
    byId.set(shell.id, byId.has(shell.id) ? null : place);
  });
  return { byKey, byId };
}

const sameIds = (left: ReadonlySet<string> = NO_IDS, right: ReadonlySet<string> = NO_IDS) =>
  left === right || (left.size === right.size && [...left].every((id) => right.has(id)));

function overlap(left: ReadonlySet<number>, right: ReadonlySet<number>): boolean {
  const [few, many] = left.size < right.size ? [left, right] : [right, left];
  for (const place of few) if (many.has(place)) return true;
  return false;
}

/** Whether a replaced thread is still found where the index has it. */
const samePlacement = (before: Shell, after: Shell, coordinatorIds: ReadonlySet<string>) => {
  if ((before.deletedAt === null) !== (after.deletedAt === null)) return false;
  const inside = isShownInsideParent(after, coordinatorIds);
  return (
    inside === isShownInsideParent(before, coordinatorIds) &&
    (!inside || before.lineage.parentThreadId === after.lineage.parentThreadId)
  );
};

/**
 * Keeps one answer per listed thread, by `environmentId:threadId`. `undefined` leaves the
 * thread out. The same map comes back while no answer changed, so its readers may skip too.
 * Whatever was asked before, the answers are those of the input asked now.
 */
export function createThreadAnswers<R>(
  answer: (thread: Shell, around: ThreadsAround, input: ThreadAnswersInput) => R | undefined,
  same: (before: R, after: R) => boolean = Object.is,
): (input: ThreadAnswersInput) => ReadonlyMap<string, R> {
  let kept: {
    readonly input: ThreadAnswersInput;
    readonly index: PlaceIndex;
    readonly answers: ReadonlyMap<string, R>;
    /** Which places in `shells` each listed thread's answer was read from. */
    readonly readBy: Map<number, ReadonlySet<number>>;
  } | null = null;

  /** The listed threads whose answer may differ from the one kept; null for all of them. */
  const placesDue = (input: ThreadAnswersInput): ReadonlySet<number> | null => {
    if (
      kept === null ||
      kept.input.nowMs !== input.nowMs ||
      !sameIds(kept.input.coordinatorIds, input.coordinatorIds) ||
      !sameIds(kept.input.unreachable, input.unreachable)
    )
      return null;
    const { shells } = kept.input;
    const listed = replacedPlaces(kept.input.threads, input.threads);
    const replaced = replacedPlaces(shells, input.shells);
    if (
      listed === null ||
      replaced === null ||
      !replaced.every((place) =>
        samePlacement(shells[place]!, input.shells[place]!, input.coordinatorIds),
      )
    )
      return null;
    const due = new Set(listed);
    const moved = new Set(replaced);
    for (const [place, read] of kept.readBy) if (overlap(read, moved)) due.add(place);
    return due;
  };

  return (input) => {
    const due = placesDue(input);
    const last = due === null ? null : kept;
    // Forgotten until every answer is made, so one that throws leaves nothing half kept.
    kept = null;
    const index = last?.index ?? indexChildren(input);
    const readBy = last?.readBy ?? new Map<number, ReadonlySet<number>>();
    const made = new Map<string, R>();
    let answers: ReadonlyMap<string, R> = last?.answers ?? made;
    let read = new Set<number>();
    const at = (place: number | null | undefined): Shell | undefined => {
      if (place == null) return undefined;
      read.add(place);
      return input.shells[place];
    };
    const around: ThreadsAround = {
      childrenOf: (key) => index.children.get(key)?.map((place) => at(place)!) ?? NO_SHELLS,
      parentShell: (key) => at((index.parents ??= indexParents(input.shells, index)).get(key)),
      peerOf: (from, threadId) => {
        const { byKey, byId } = (index.peers ??= indexPeers(input.shells));
        return at(byKey.get(`${from.environmentId}:${threadId}`) ?? byId.get(threadId));
      },
    };
    const ask = (thread: Shell, place: number) => {
      const key = threadKeyOf(thread);
      const now = answer(thread, around, input);
      if (read.size > 0) {
        readBy.set(place, read);
        read = new Set();
      } else readBy.delete(place);
      const before = answers.get(key);
      if (before === undefined ? now === undefined : now !== undefined && same(before, now)) return;
      const changed = answers === last?.answers ? new Map(answers) : (answers as Map<string, R>);
      if (now === undefined) changed.delete(key);
      else changed.set(key, now);
      answers = changed;
    };
    if (due === null) input.threads.forEach(ask);
    else for (const place of due) ask(input.threads[place]!, place);
    kept = { input, index, answers, readBy };
    return answers;
  };
}

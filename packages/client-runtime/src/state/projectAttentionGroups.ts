/**
 * One project's attention, kept between updates. `aggregateProjectAttention` reads a whole
 * thread list for every project on screen; here an update reads again only the conversations
 * whose threads changed. Both give the same answer, and a list this file cannot follow (a
 * thread listed twice, a lineage that leaves its project) still goes there.
 */
import {
  classifyProjectActions,
  type ProjectAction,
} from "@specweave-studio/shared/projectAttention";

import { subagentExecutionStatus, type EnvironmentThreadShell } from "./models.ts";
import {
  aggregateProjectAttention,
  attentionKeysOf,
  attentionMemberKey,
  attentionOwnerMachine,
  inheritRootSettlement,
  isLeadHandledPendingRequest,
  MACHINES_CATCHING_UP_LABEL,
  MACHINES_UNREACHABLE_LABEL,
  needsYouLabel,
  observeProjectThread,
  remoteWorkerLaunchers,
  reportsToParentAgent,
  sameAttentionMembers,
  SUBAGENT_QUESTION_WAIT,
  subagentQuestionWait,
  threadDependencyWait,
  type AttentionMember,
  type AttentionRoot,
  type ProjectAttention,
  type RemoteAsk,
} from "./projectAttention.ts";

type Shell = EnvironmentThreadShell;
type Raises = NonNullable<Parameters<typeof aggregateProjectAttention>[0]["raises"]>;

/** Whether a thread is one of the project's visible conversations. */
export type IsAttentionRoot = (
  thread: Shell,
  member: AttentionMember,
  /** Another thread of the same project on the same machine. */
  lookup: (threadId: string) => Shell | undefined,
) => boolean;

export interface ProjectAttentionInput {
  readonly members: readonly AttentionMember[];
  readonly threads: readonly Shell[];
  readonly raises?: Raises | undefined;
  readonly isRoot: IsAttentionRoot;
  /** The whole-list rule, for a list this file cannot follow. */
  readonly roots: (threads: readonly Shell[], members: readonly AttentionMember[]) => Shell[];
}

// ── A thread list by project ─────────────────────────────────────────
interface ProjectRows {
  readonly threads: readonly Shell[];
  /** Each row's place in the list. */
  readonly places: readonly number[];
}
interface ListIndex {
  readonly all: readonly Shell[];
  readonly projects: Map<string, ProjectRows>;
  readonly byId: Map<string, Shell>;
  /** Projects with a lineage that leaves its project, at either end. */
  readonly crossed: ReadonlySet<string>;
  /** False when a machine lists one thread id twice. */
  readonly regular: boolean;
  /**
   * What was last read for each project. It follows the list while every thread keeps its
   * place; a list read afresh starts without any, so a thread that came or went is seen.
   */
  readonly groups: Map<string, readonly Group[]>;
  /** When it was last asked for, counted in lists. */
  used: number;
}
const isGone = (thread: Shell) => thread.archivedAt != null || thread.deletedAt != null;

function readList(all: readonly Shell[]): ListIndex {
  const projects = new Map<string, { threads: Shell[]; places: number[] }>();
  const byId = new Map<string, Shell>();
  all.forEach((thread, place) => {
    const keys = attentionKeysOf(thread);
    let rows = projects.get(keys.member);
    if (rows === undefined) projects.set(keys.member, (rows = { threads: [], places: [] }));
    rows.threads.push(thread);
    rows.places.push(place);
    byId.set(keys.environmentThread, thread);
  });
  const parentOf = (thread: Shell) => {
    const key = attentionKeysOf(thread).parent;
    return key === null ? undefined : byId.get(key);
  };
  const crossed = new Set<string>();
  for (const thread of all) {
    let parent = parentOf(thread);
    if (parent === undefined || parent.projectId === thread.projectId) continue;
    crossed.add(attentionKeysOf(thread).member);
    for (const seen = new Set<Shell>(); parent !== undefined && !seen.has(parent);) {
      seen.add(parent);
      crossed.add(attentionKeysOf(parent).member);
      parent = parentOf(parent);
    }
  }
  const regular = byId.size === all.length;
  return { all, projects, byId, crossed, regular, groups: new Map(), used: 0 };
}

/** Everything that decides which conversation a thread belongs to; the rest is its state. */
function samePlace(before: Shell, after: Shell): boolean {
  const was = attentionKeysOf(before);
  const is = attentionKeysOf(after);
  return (
    was.identity === is.identity &&
    was.parent === is.parent &&
    before.lineage?.relationshipToParent === after.lineage?.relationshipToParent &&
    before.lineage?.parentThreadId === after.lineage?.parentThreadId &&
    before.lineage?.rootThreadId === after.lineage?.rootThreadId &&
    before.createdBy === after.createdBy &&
    before.listing === after.listing &&
    before.source?.purpose === after.source?.purpose &&
    (before.archivedAt == null) === (after.archivedAt == null) &&
    (before.deletedAt == null) === (after.deletedAt == null)
  );
}

const MAX_CARRIED_CHANGES = 16;
/** The next list's index, when a few threads changed and every one kept its place. */
function carriedOver(from: ListIndex, all: readonly Shell[]): ListIndex | null {
  if (from.all.length !== all.length) return null;
  const changed: number[] = [];
  for (let place = 0; place < all.length; place += 1) {
    if (all[place] === from.all[place]) continue;
    if (changed.push(place) > MAX_CARRIED_CHANGES) return null;
    if (!samePlace(from.all[place]!, all[place]!)) return null;
  }
  // The maps are edited: `from` leaves the cache below. A project's rows are replaced, not
  // edited, because kept results compare against the ones they read.
  for (const place of changed) {
    const thread = all[place]!;
    const { member, environmentThread } = attentionKeysOf(thread);
    const { threads, places } = from.projects.get(member)!;
    from.projects.set(member, { threads: threads.with(placeOf(places, place), thread), places });
    from.byId.set(environmentThread, thread);
  }
  return { ...from, all };
}
function placeOf(places: readonly number[], place: number): number {
  let low = 0;
  let high = places.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (places[middle]! < place) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * The lists on screen: the sidebar's, the open project page's (with its archived rows) and
 * the overview's. One nobody asks for any more goes after a few updates, with its threads.
 */
const MAX_LISTS = 3;
const UNUSED_LISTS = 8;
let lists: readonly ListIndex[] = [];
let listsRead = 0;
function indexOf(all: readonly Shell[]): ListIndex {
  let index = lists.find((kept) => kept.all === all);
  if (index === undefined) {
    let from: ListIndex | undefined;
    for (const kept of lists) {
      const next = carriedOver(kept, all);
      if (next === null) continue;
      from = kept;
      index = next;
      break;
    }
    index ??= readList(all);
    listsRead += 1;
    lists = [
      index,
      ...lists.filter((kept) => kept !== from && listsRead - kept.used <= UNUSED_LISTS),
    ].slice(0, MAX_LISTS);
  }
  index.used = listsRead;
  return index;
}

// ── One project's conversations ──────────────────────────────────────
interface Conversation {
  /** The places of its root and of every thread that reports into it. */
  readonly root: number;
  readonly rows: readonly number[];
  /** Holds a question its lead may settle, so another conversation's update can answer it. */
  readonly asksLead: boolean;
  /** Has an ask on a machine that is not live. */
  readonly stale: boolean;
}
interface Group {
  readonly members: readonly AttentionMember[];
  readonly memberOf: ReadonlyMap<string, AttentionMember>;
  readonly raises: Raises | undefined;
  readonly launchers: ReadonlyMap<string, string>;
  readonly projects: readonly (ProjectRows | undefined)[];
  readonly conversationAt: ReadonlyMap<number, number>;
  readonly conversations: readonly Conversation[];
  readonly result: ProjectAttention;
}

function readConversation(
  index: ListIndex,
  group: Pick<Group, "memberOf" | "raises" | "launchers">,
  at: Pick<Conversation, "root" | "rows">,
): { readonly root: AttentionRoot; readonly conversation: Conversation } {
  const thread = index.all[at.root]!;
  const member = group.memberOf.get(attentionKeysOf(thread).member)!;
  const { coordinatorThreadId, freshness } = member;
  const actions: ProjectAction[] = [];
  const waits: string[] = [];
  let working = false;
  let descendantWorking = false;
  let asksLead = false;
  let stale = false;
  for (const place of at.rows) {
    const row = index.all[place]!;
    const leadKey = attentionKeysOf(row).parent;
    const lead = leadKey === null ? undefined : index.byId.get(leadKey);
    asksLead ||=
      isLeadHandledPendingRequest(row.source?.pendingRuntimeRequest) &&
      reportsToParentAgent(row, coordinatorThreadId);
    const question = subagentQuestionWait(row, lead, coordinatorThreadId);
    const observation = inheritRootSettlement(
      observeProjectThread(row, freshness, question !== null, coordinatorThreadId),
      thread,
    );
    const asks = classifyProjectActions(observation);
    if (freshness !== "live") {
      stale ||= asks.length > 0;
      continue;
    }
    actions.push(...asks);
    // A root whose own run failed reads as failed, even with a subagent still waiting.
    const wait =
      observation.settled || thread.runtime?.status === "failed"
        ? null
        : question === "lead"
          ? SUBAGENT_QUESTION_WAIT
          : threadDependencyWait(row);
    if (wait && !waits.includes(wait)) waits.push(wait);
    const live =
      thread.settledOverride !== "settled" &&
      observation.active &&
      row.runtime?.status !== "waiting" &&
      (row.lineage?.relationshipToParent !== "subagent" ||
        subagentExecutionStatus({ thread: row }) === "running");
    if (row === thread) working ||= live;
    else descendantWorking ||= live;
  }
  const root: AttentionRoot = {
    key: attentionKeysOf(thread).identity,
    thread,
    coordinator: coordinatorThreadId === thread.id,
    freshness,
    actions,
    working,
    descendantWorking,
    waits,
  };
  const conversation = { root: at.root, rows: at.rows, asksLead, stale };
  if (group.raises === undefined) return { root, conversation };
  const ownerMachineId = attentionOwnerMachine(thread, group.launchers);
  return {
    root: { ...root, ownerMachineId, raised: group.raises(thread, ownerMachineId) },
    conversation,
  };
}

/** The counts and the label, from what was read. */
function summary(
  members: readonly AttentionMember[],
  roots: readonly AttentionRoot[],
  conversations: readonly Conversation[],
  rest: Pick<ProjectAttention, "remoteAsks" | "unreadMachines" | "complete">,
): ProjectAttention {
  let needing = rest.remoteAsks?.length ?? 0;
  let count = rest.remoteAsks?.filter((ask) => ask.raised !== false).length ?? 0;
  let working = 0;
  for (const root of roots) {
    if (root.actions.length > 0) {
      needing += 1;
      if (root.raised !== false) count += 1;
    } else if (root.working && !root.coordinator) working += 1;
  }
  const unread = rest.unreadMachines ?? [];
  const label = rest.complete
    ? needsYouLabel(count)
    : count > 0
      ? `${needsYouLabel(count)} · ${unread.length > 0 ? `${unread.join(", ")} not fully read` : "partial"}`
      : members.length > 0 && members.every((m) => m.freshness === "live")
        ? "Some threads could not be read"
        : members.length === 0 ||
            members.some((m) => m.freshness === "offline" || m.freshness === "unauthorized")
          ? MACHINES_UNREACHABLE_LABEL
          : MACHINES_CATCHING_UP_LABEL;
  return {
    ...rest,
    roots,
    count,
    elsewhere: needing - count,
    staleCount: conversations.filter((conversation) => conversation.stale).length,
    working,
    label,
  };
}

function readGroup(
  index: ListIndex,
  input: ProjectAttentionInput,
  projects: readonly (ProjectRows | undefined)[],
): Group {
  const { members, raises } = input;
  const memberOf = new Map(
    members.map((m) => [attentionMemberKey(m.environmentId, m.projectId), m]),
  );
  const places = projects.flatMap((rows) => rows?.places ?? []);
  if (projects.length > 1) places.sort((a, b) => a - b);
  const held: { root: number; rows: number[] }[] = [];
  const rootSlots = new Map<Shell, number>();
  for (const place of places) {
    const thread = index.all[place]!;
    if (isGone(thread)) continue;
    const lookup = (id: string) => {
      const found = index.byId.get(`${thread.environmentId}\u0000${id}`);
      return found?.projectId === thread.projectId ? found : undefined;
    };
    if (!input.isRoot(thread, memberOf.get(attentionKeysOf(thread).member)!, lookup)) continue;
    rootSlots.set(thread, held.length);
    held.push({ root: place, rows: [] });
  }

  let complete = members.length > 0 && members.every((m) => m.freshness === "live");
  // Whether anything but a named machine's unread workers is missing.
  let otherGap = !complete;
  const conversationAt = new Map<number, number>();
  for (const place of places) {
    const thread = index.all[place]!;
    if (isGone(thread)) continue;
    let current = thread;
    let slot = rootSlots.get(thread);
    const isRoot = slot !== undefined;
    let steps = 0;
    let seen: Set<Shell> | undefined;
    while (
      slot === undefined &&
      (current.lineage?.relationshipToParent === "subagent" ||
        current.lineage?.parentThreadId ||
        current.forkedFrom?.type === "run")
    ) {
      // Only a malformed cycle goes this deep.
      if ((steps += 1) > 8) {
        if ((seen ??= new Set()).has(current)) {
          complete = false;
          otherGap = true;
          break;
        }
        seen.add(current);
      }
      const parentKey = attentionKeysOf(current).parent;
      const parent = parentKey === null ? undefined : index.byId.get(parentKey);
      if (parent === undefined) {
        complete = false;
        otherGap = true;
        break;
      }
      if (isGone(parent)) break;
      current = parent;
      slot = rootSlots.get(current);
    }
    if (slot === undefined) continue;
    if (!isRoot && thread.lineage?.relationshipToParent !== "subagent") continue;
    held[slot]!.rows.push(place);
    conversationAt.set(place, slot);
  }

  const remoteAsks: RemoteAsk[] = [];
  const unreadMachines = new Set<string>();
  const represented = new Set<string>();
  if (members.some((m) => (m.remoteWorkers?.length ?? 0) > 0))
    for (const place of conversationAt.keys())
      represented.add(attentionKeysOf(index.all[place]!).environmentThread);
  const asked = new Set<string>();
  for (const member of members) {
    if (member.remoteWorkersComplete === false) {
      complete = false;
      otherGap = true;
    }
    for (const follower of member.remoteWorkers ?? []) {
      if (["disposed", "idle", "wake_pending"].includes(follower.state)) continue;
      if (follower.state === "paused_auth") {
        complete = false;
        otherGap = true;
        continue;
      }
      const followed = follower.remoteThreadId
        ? `${follower.environmentId}\u0000${follower.remoteThreadId}`
        : null;
      if (followed !== null && represented.has(followed)) continue;
      const waits =
        followed !== null &&
        follower.state === "following" &&
        member.freshness === "live" &&
        follower.reachable !== false &&
        follower.lastStatus === "waiting_on_you" &&
        // Loaded here under any project, it is that project's row to count.
        !index.byId.has(followed);
      if (waits) {
        if (asked.has(followed)) continue;
        asked.add(followed);
        const raised = raises?.({ environmentId: follower.environmentId }, member.environmentId);
        remoteAsks.push({
          environmentId: follower.environmentId,
          threadId: follower.remoteThreadId!,
          title: follower.title?.trim() ?? "",
          machineLabel: follower.machineLabel ?? null,
          ...(raised === undefined ? {} : { raised }),
        });
        continue;
      }
      complete = false;
      if (follower.machineLabel && member.freshness === "live")
        unreadMachines.add(follower.machineLabel);
      else otherGap = true;
    }
  }

  const base = { memberOf, raises, launchers: remoteWorkerLaunchers(members) };
  const read = held.map((at) => readConversation(index, base, at));
  const conversations = read.map((entry) => entry.conversation);
  const unread = otherGap ? [] : [...unreadMachines];
  return {
    ...base,
    members,
    projects,
    conversationAt,
    conversations,
    result: summary(
      members,
      read.map((entry) => entry.root),
      conversations,
      {
        complete,
        ...(remoteAsks.length > 0 ? { remoteAsks } : {}),
        ...(unread.length > 0 ? { unreadMachines: unread } : {}),
      },
    ),
  };
}

/** The places whose thread changed. Rows are replaced as a whole, so an equal array is unchanged. */
function changedPlaces(before: Group["projects"], after: Group["projects"]): number[] {
  const changed: number[] = [];
  after.forEach((is, project) => {
    const was = before[project];
    if (is === undefined || was === undefined || was === is) return;
    for (let row = 0; row < is.threads.length; row += 1)
      if (was.threads[row] !== is.threads[row]) changed.push(is.places[row]!);
  });
  return changed;
}

/** The group after an update: its changed conversations read again, every other root kept. */
function updated(
  group: Group,
  index: ListIndex,
  projects: readonly (ProjectRows | undefined)[],
  changed: readonly number[],
): Group {
  const touched = new Set<number>();
  for (const place of changed) {
    const slot = group.conversationAt.get(place);
    if (slot !== undefined) touched.add(slot);
  }
  group.conversations.forEach((conversation, slot) => {
    if (conversation.asksLead) touched.add(slot);
  });
  if (touched.size === 0) return { ...group, projects };
  const conversations = group.conversations.slice();
  const roots = group.result.roots.slice();
  for (const slot of touched) {
    const read = readConversation(index, group, conversations[slot]!);
    conversations[slot] = read.conversation;
    roots[slot] = read.root;
  }
  const { remoteAsks, unreadMachines, complete } = group.result;
  return {
    ...group,
    projects,
    conversations,
    result: summary(group.members, roots, conversations, {
      complete,
      ...(remoteAsks === undefined ? {} : { remoteAsks }),
      ...(unreadMachines === undefined ? {} : { unreadMachines }),
    }),
  };
}

/** Two readers of one list may raise by different rules, or by none. */
const MAX_RULES = 2;

/** What `aggregateProjectAttention` says of these members, at the price of what changed. */
export function projectAttentionOf(input: ProjectAttentionInput): ProjectAttention {
  const { members, threads, raises } = input;
  const index = indexOf(threads);
  const keys = members.map((m) => attentionMemberKey(m.environmentId, m.projectId));
  if (
    !index.regular ||
    new Set(keys).size !== keys.length ||
    keys.some((key) => index.crossed.has(key))
  )
    return aggregateProjectAttention({
      members,
      roots: input.roots(threads, members),
      threads,
      raises,
    });
  const key = keys.join("\u0001");
  const projects = keys.map((member) => index.projects.get(member));
  const kept = index.groups.get(key) ?? [];
  const from = kept.find(
    (group) => group.raises === raises && sameAttentionMembers(group.members, members),
  );
  const changed = from === undefined ? [] : changedPlaces(from.projects, projects);
  const next =
    from === undefined
      ? readGroup(index, input, projects)
      : changed.length === 0
        ? from
        : updated(from, index, projects, changed);
  if (next !== kept[0])
    index.groups.set(key, [next, ...kept.filter((group) => group !== from)].slice(0, MAX_RULES));
  return next.result;
}

export function __resetProjectAttentionForTests(): void {
  lists = [];
  listsRead = 0;
}

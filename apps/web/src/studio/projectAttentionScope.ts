// Pure scope rules for project attention. They live apart from the React hooks
// in useProjectAttention so callers and tests can use them without loading the
// fleet and shell atom graph.
import type { EnvironmentThreadShell } from "@specweave-studio/client-runtime/state/shell";
import type {
  AttentionMember,
  ProjectAttention,
} from "@specweave-studio/client-runtime/state/projectAttention";
import { projectAttentionOf } from "@specweave-studio/client-runtime/state/projectAttentionGroups";
import type { AttentionRaise } from "./attentionRaise";
import { projectCoordinatorRole } from "./projectCoordinatorThreads";
import { isAgentOwnedProjectThread } from "./projectPaneThreads";
import { isNestedSubagentThread } from "./threadSubagents";

export interface AttentionProjectMember {
  readonly environmentId: string;
  readonly id: string;
  readonly workspaceSettings?:
    | {
        readonly coordinatorThreadId?: string | null | undefined;
        readonly logicalProject?:
          | {
              readonly members: readonly {
                environmentId: string;
                projectId: string;
                coordinatorThreadId: string;
              }[];
            }
          | undefined;
      }
    | null
    | undefined;
}
const NO_IDS: ReadonlySet<string> = new Set();
const coordinatorIds = new WeakMap<AttentionMember, ReadonlySet<string>>();
function coordinatorIdsOf(member: AttentionMember): ReadonlySet<string> {
  if (!member.coordinatorThreadId) return NO_IDS;
  let ids = coordinatorIds.get(member);
  if (ids === undefined) coordinatorIds.set(member, (ids = new Set([member.coordinatorThreadId])));
  return ids;
}

/**
 * Whether a thread is one of its project's visible conversations. `lookup` finds
 * another thread of the same project on the same machine. The kept attention
 * (`projectAttentionGroups`) lists every field this reads as part of a thread's place.
 */
export function isAttentionRoot(
  thread: EnvironmentThreadShell,
  member: AttentionMember,
  lookup: (threadId: string) => EnvironmentThreadShell | undefined,
): boolean {
  const { projectId, coordinatorThreadId } = member;
  const role = projectCoordinatorRole(thread.id, { projectId, coordinatorThreadId });
  if (role !== null) return role === "current";
  return (
    !isNestedSubagentThread(thread, coordinatorIdsOf(member)) &&
    (member.includeUserRoots === true ||
      isAgentOwnedProjectThread(thread, coordinatorThreadId, lookup))
  );
}
export function projectAttentionRoots(
  threads: readonly EnvironmentThreadShell[],
  members: readonly AttentionMember[],
) {
  return threads.filter((thread) => {
    const member = members.find(
      (m) => m.environmentId === thread.environmentId && m.projectId === thread.projectId,
    );
    return (
      member !== undefined &&
      isAttentionRoot(thread, member, (id) =>
        threads.find(
          (t) =>
            t.environmentId === thread.environmentId &&
            t.projectId === thread.projectId &&
            t.id === id,
        ),
      )
    );
  });
}
/**
 * What a list of threads asks of the person for these members, kept between
 * updates: a changed thread reads again only the conversation it belongs to.
 */
export function attentionOf(
  members: readonly AttentionMember[],
  threads: readonly EnvironmentThreadShell[],
  raises?: AttentionRaise,
): ProjectAttention {
  return projectAttentionOf({
    members,
    threads,
    raises,
    isRoot: isAttentionRoot,
    roots: projectAttentionRoots,
  });
}
/** Each listed project's members: its own copies and those of the projects linked to it. */
export function attentionMembersByProject(
  groups: readonly { readonly projectKey: string }[],
  scopes: ReadonlyMap<string, readonly AttentionProjectMember[]>,
  members: readonly AttentionMember[],
): ReadonlyMap<string, readonly AttentionMember[]> {
  return new Map(
    groups.map(({ projectKey }) => {
      const own = new Set(
        expandAttentionProjects(scopes.get(projectKey) ?? []).map(
          (project) => `${project.environmentId}:${project.id}`,
        ),
      );
      return [projectKey, members.filter((m) => own.has(`${m.environmentId}:${m.projectId}`))];
    }),
  );
}
let lastByProject: ReadonlyMap<string, ProjectAttention> = new Map();
/**
 * {@link attentionOf} for each project a list shows. The same map while no project's
 * attention changed, so a thread's progress does not draw every project row again.
 */
export function attentionByProjectOf(
  membersByProject: ReadonlyMap<string, readonly AttentionMember[]>,
  threads: readonly EnvironmentThreadShell[],
  raises: AttentionRaise,
): ReadonlyMap<string, ProjectAttention> {
  const next = new Map(
    [...membersByProject].map(([key, members]) => [key, attentionOf(members, threads, raises)]),
  );
  const same =
    next.size === lastByProject.size &&
    [...next].every(([key, attention]) => lastByProject.get(key) === attention);
  if (!same) lastByProject = next;
  return lastByProject;
}
export function expandAttentionProjects(
  projects: readonly AttentionProjectMember[],
): AttentionProjectMember[] {
  const result = new Map(projects.map((p) => [JSON.stringify([p.environmentId, p.id]), p]));
  for (const project of projects)
    for (const member of project.workspaceSettings?.logicalProject?.members ?? []) {
      const key = JSON.stringify([member.environmentId, member.projectId]);
      if (!result.has(key))
        result.set(key, {
          environmentId: member.environmentId,
          id: member.projectId,
          workspaceSettings: {
            coordinatorThreadId: member.coordinatorThreadId,
            logicalProject: project.workspaceSettings?.logicalProject,
          },
        });
    }
  return [...result.values()];
}

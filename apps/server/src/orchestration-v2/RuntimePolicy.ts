import {
  teamRulesFolderLaunchRefusal,
  teamRulesInstanceDriver,
  teamRulesInstanceHasLaunchValues,
  teamRulesTurnRefusal,
} from "@specweave-studio/shared/teamRules";
import { currentCliName } from "../cli/cliName.ts";
import { currentTeamRules, teamRulesForFolder } from "../teamRules/TeamRules.ts";
import { isAutomatedProject } from "@specweave-studio/shared/projectOrigin";
import { resolveProjectSettings } from "@specweave-studio/shared/projectSettings";
import {
  advisorGuidance,
  claudeBuiltInAdvisorModel,
  claudeSessionAdvisor,
  effectiveThreadAdvisorMode,
  preferredAdvisor,
} from "@specweave-studio/shared/advisor";
import {
  ModelSelection,
  OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  resolveAgentInstructions,
  type RuntimeMode,
  withServiceInstructions,
} from "@specweave-studio/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import {
  ProviderAdapterV2RuntimePolicy,
  type ProviderAdapterV2RuntimePolicy as ProviderAdapterV2RuntimePolicyType,
} from "./ProviderAdapter.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { checkoutTrustCoversDriver } from "./checkoutTrustSessions.ts";
import {
  checkoutUntrustedForCwd,
  isInsideFolder,
  projectSettingsUntrustedOf,
} from "./checkoutTrustForCwd.ts";
import * as ServerConfig from "../config.ts";
import { ensureProjectRuntimeRoot } from "../project/ProjectRuntimeRoot.ts";
import { resolvePolicyProjectAdditionalDirectories } from "../project/ProjectEnvironmentRuntime.ts";
import { resolveRunFolder, type RunFolder } from "../project/ProjectRunFolder.ts";
import {
  conversationIsNarrow,
  projectKeepsConversationsNarrow,
  threadIsConversation,
} from "../project/assistantNarrowMode.ts";
import { isScratchWorkspaceRoot } from "../project/scratchProject.ts";
import { providerEnforcesNoShell } from "@specweave-studio/contracts";
import { makeProviderGitHubCredential } from "../sourceControl/providerGitHubCredential.ts";
import * as ServerSettings from "../serverSettings.ts";
import { projectUsesWorktrees } from "../mcp/toolkits/project/launchWorkspace.ts";

/**
 * ERRORS
 */
export class RuntimePolicyResolveError extends Schema.TaggedError<RuntimePolicyResolveError>()(
  "RuntimePolicyResolveError",
  {
    projectId: ProjectId,
    providerInstanceId: ProviderInstanceId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to resolve runtime policy for provider instance ${this.providerInstanceId} in project ${this.projectId}.`;
  }
}

export const RuntimePolicyV2Error = Schema.Union([RuntimePolicyResolveError]);
export type RuntimePolicyV2Error = typeof RuntimePolicyV2Error.Type;

export const RuntimePolicyV2Override = Schema.Struct({
  cwd: Schema.optional(Schema.String),
  approvalPolicy: Schema.optional(Schema.Unknown),
  sandboxPolicy: Schema.optional(Schema.Unknown),
  reasoningEffort: Schema.optional(Schema.String),
});
export type RuntimePolicyV2Override = typeof RuntimePolicyV2Override.Type;

/**
 * SERVICE DEFINITION
 */
export interface RuntimePolicyV2Shape {
  readonly resolve: (input: {
    readonly thread: OrchestrationV2AppThread;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<ProviderAdapterV2RuntimePolicyType, RuntimePolicyV2Error>;
}

export class RuntimePolicyV2 extends Context.Service<RuntimePolicyV2, RuntimePolicyV2Shape>()(
  "specweave-studio/orchestration-v2/RuntimePolicy/RuntimePolicyV2",
) {}

/**
 * IMPLEMENTATIONS
 */
export const layer: Layer.Layer<RuntimePolicyV2> = Layer.succeed(RuntimePolicyV2, {
  resolve: (input) =>
    Effect.succeed({
      runtimeMode: input.thread.runtimeMode,
      interactionMode: input.thread.interactionMode,
      cwd: input.thread.worktreePath,
    }),
});

/**
 * The mode a provider runs a thread in. A mode the provider does not offer
 * (a thread set before it stopped offering it, or a stale client) runs in
 * Supervised rather than having Studio imitate it.
 */
export function providerRuntimeMode(
  runtimeMode: RuntimeMode,
  supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined,
): RuntimeMode {
  return supportedRuntimeModes === undefined ||
    supportedRuntimeModes.length === 0 ||
    supportedRuntimeModes.includes(runtimeMode)
    ? runtimeMode
    : "approval-required";
}

export const layerFromProjectStore: Layer.Layer<
  RuntimePolicyV2,
  never,
  | ProjectStore.ProjectStoreV2
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ServerSettings.ServerSettingsService
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const resolveLogin = yield* makeProviderGitHubCredential;
    // Provider snapshots, for which Claude model may advise a Claude thread.
    // Optional so layers built without the registry (most tests) keep working:
    // without it no Claude pair is found and a thread whose advisor is on
    // consults through the studio-code tool. Read again per turn when the
    // layer was built before the registry.
    const builtProviderRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
    const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const fileSystemOpt = yield* Effect.serviceOption(FileSystem.FileSystem);
    const pathOpt = yield* Effect.serviceOption(Path.Path);
    const managedRuntimeRoot = (projectId: string) =>
      Option.isNone(serverConfig)
        ? Effect.fail("This project has no folder and the app's data folder is unknown.")
        : Effect.tryPromise({
            try: () =>
              ensureProjectRuntimeRoot(serverConfig.value.baseDir, {
                id: projectId,
                workspaceRoot: null,
              }),
            catch: (cause) => String(cause),
          });
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolve")(function* (input) {
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.mapError(
            (cause) =>
              new RuntimePolicyResolveError({
                projectId: input.thread.projectId,
                providerInstanceId: input.modelSelection.instanceId,
                cause,
              }),
          ),
        );
        const projectOverrides = settings.projectSettingsOverrides[input.thread.projectId];
        const instance = yield* providerInstances.getInstance(input.modelSelection.instanceId);
        const worktreePath = input.thread.worktreePath;
        // A chat that left a project keeps that project's folders, so it never runs in the
        // folder all chats share.
        if (worktreePath === null && input.thread.leftProject != null) {
          return yield* new RuntimePolicyResolveError({
            projectId: input.thread.projectId,
            providerInstanceId: input.modelSelection.instanceId,
            cause: "This chat's folder is not set. Move it back to its project to continue.",
          });
        }
        const localProject =
          worktreePath === null
            ? yield* projects.get(input.thread.projectId).pipe(
                Effect.mapError(
                  (cause) =>
                    new RuntimePolicyResolveError({
                      projectId: input.thread.projectId,
                      providerInstanceId: input.modelSelection.instanceId,
                      cause,
                    }),
                ),
                Effect.flatMap(
                  Option.match({
                    onNone: () =>
                      Effect.fail(
                        new RuntimePolicyResolveError({
                          projectId: input.thread.projectId,
                          providerInstanceId: input.modelSelection.instanceId,
                          cause: "Project not found.",
                        }),
                      ),
                    onSome: (project) => Effect.succeed(project),
                  }),
                ),
              )
            : null;
        // A project with no folder runs in its app-managed folder, made now if needed;
        // never in the home folder or wherever the server process happens to be. So does
        // a project whose folder is not there now (2033): the stored path is checked on
        // every turn and never created, so work returns to it once it is back.
        const resolveError = (cause: unknown) =>
          new RuntimePolicyResolveError({
            projectId: input.thread.projectId,
            providerInstanceId: input.modelSelection.instanceId,
            cause,
          });
        const runFolder: RunFolder | null =
          localProject === null
            ? null
            : localProject.workspaceRoot === null
              ? {
                  cwd: yield* managedRuntimeRoot(localProject.projectId).pipe(
                    Effect.mapError(resolveError),
                  ),
                }
              : Option.isNone(serverConfig)
                ? { cwd: localProject.workspaceRoot }
                : yield* Effect.tryPromise({
                    try: () =>
                      resolveRunFolder(serverConfig.value.baseDir, {
                        id: localProject.projectId,
                        workspaceRoot: localProject.workspaceRoot,
                      }),
                    catch: (cause) => resolveError(String(cause)),
                  });
        const cwd = runFolder === null ? worktreePath! : runFolder.cwd;
        const missingProjectFolder = runFolder?.missingProjectFolder;
        // Every provider turn passes here, whichever entry point started it, so
        // this is where Team rules hold. Refused, never lowered silently: the
        // message says what to change and the stored mode stays as it was.
        const driver =
          instance?.driverKind ??
          teamRulesInstanceDriver(settings, input.modelSelection.instanceId);
        // The project's own folder even while it is missing: the app folder has no
        // remotes, and reading it would drop the project's rules and the machine's zones.
        const folderRules = yield* teamRulesForFolder(missingProjectFolder?.path ?? cwd);
        const teamRulesRefusal =
          teamRulesTurnRefusal(folderRules, {
            runtimeMode: input.thread.runtimeMode,
            driver,
            model: input.modelSelection.model,
            carried: input.thread.origin?.carried,
          }) ??
          teamRulesFolderLaunchRefusal(
            folderRules,
            yield* currentTeamRules,
            driver,
            teamRulesInstanceHasLaunchValues(
              settings,
              input.modelSelection.instanceId,
              driver,
              process.env,
            ),
          );
        if (teamRulesRefusal !== null) {
          return yield* new RuntimePolicyResolveError({
            projectId: input.thread.projectId,
            providerInstanceId: input.modelSelection.instanceId,
            cause: teamRulesRefusal.message,
          });
        }
        const supportedRuntimeModes =
          instance === undefined
            ? undefined
            : (yield* instance.snapshot.getSnapshot).supportedRuntimeModes;
        // A thread in the project's own checkout may not add a worktree while
        // the project's Use worktrees switch is off; with it on (an umbrella
        // folder, a coordinator) the agent may still make one itself.
        // A thread with its own folder outside the project folder gets a git
        // that refuses commits and branch switches in the project's clones.
        const threadFolderProjectRead =
          worktreePath === null
            ? { project: null, failed: false }
            : // A chat that left a project still works beside that project's clones.
              yield* projects
                .get(input.thread.leftProject?.projectId ?? input.thread.projectId)
                .pipe(
                  Effect.map((found) => ({ project: Option.getOrNull(found), failed: false })),
                  // Best effort for the worktree guard below; the narrow check
                  // fails closed on a failed read instead (1687 AC-05).
                  Effect.catchCause(() => Effect.succeed({ project: null, failed: true })),
                );
        const threadFolderProject = threadFolderProjectRead.project;
        const manualWorktreesBlocked =
          localProject !== null
            ? !projectUsesWorktrees(
                resolveProjectSettings(settings, input.thread.projectId, localProject),
              )
            : threadFolderProject !== null &&
                input.thread.leftProject?.pinnedFolder === worktreePath
              ? // It is in the project folder itself, under that project's rule, as before it left.
                !projectUsesWorktrees(
                  resolveProjectSettings(
                    settings,
                    threadFolderProject.projectId,
                    threadFolderProject,
                  ),
                )
              : threadFolderProject !== null &&
                  threadFolderProject.workspaceRoot !== null &&
                  worktreePath !== null &&
                  !isInsideFolder(threadFolderProject.workspaceRoot, worktreePath)
                ? threadFolderProject.workspaceRoot
                : false;
        const advisorChild = input.thread.purpose === "advisor";
        // A review thread follows "off" unless it chose On itself.
        const advisorMode = effectiveThreadAdvisorMode(input.thread);
        const advisorSettings = resolveProjectSettings(settings, input.thread.projectId).settings;
        const guidance = advisorGuidance({
          mode: advisorMode,
          settings: advisorSettings.advisor,
          advisorChild,
        });
        const claudeAdvisor =
          driver !== "claudeAgent"
            ? undefined
            : yield* Effect.gen(function* () {
                const providerRegistry = Option.isSome(builtProviderRegistry)
                  ? builtProviderRegistry
                  : yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
                const providers = Option.isSome(providerRegistry)
                  ? yield* providerRegistry.value.getProviders
                  : [];
                const decision = claudeSessionAdvisor({
                  advisorChild,
                  mode: advisorMode,
                  settings: advisorSettings.advisor,
                  builtInModel: claudeBuiltInAdvisorModel({
                    providers,
                    thread: input.modelSelection,
                    // From the order alone, never from live usage: a choice
                    // that followed usage would restart the session on each change.
                    advisor: preferredAdvisor({
                      providers,
                      model: advisorSettings.advisor.model,
                      lanes: advisorSettings.modelLanes,
                      sourceOrder: advisorSettings.defaultModelProviders,
                    }),
                  }),
                  // The adapter knows the session's context size and applies the limit.
                  contextTokens: null,
                  previousRoute: null,
                });
                return decision.kind === "inherit"
                  ? undefined
                  : decision.kind === "disable"
                    ? ({ kind: "disable" } as const)
                    : ({
                        kind: "model",
                        model: decision.model,
                        contextLimit: advisorSettings.advisor.builtInContextLimit,
                      } as const);
              });
        const coordinatorProject = localProject ?? threadFolderProject;
        // A narrow personal-assistant conversation runs with no shell and
        // writes kept inside its own folder (1687 AC-05). Where the project
        // could not be read the personal check fails closed: a conversation
        // on an enforcing provider is treated as narrow rather than open.
        const narrow = threadFolderProjectRead.failed
          ? threadIsConversation(input.thread) && providerEnforcesNoShell(driver)
          : conversationIsNarrow({
              project: coordinatorProject,
              thread: input.thread,
              driver,
            });
        // "Trust this checkout's agent settings" off: Cursor, Claude and Gemini
        // load none of the checkout's own agent settings. A project that could
        // not be read is treated as untrusted, like the narrow check above.
        // The closest owner of the folder counts too (AC-04): a trusted
        // project's thread in an untrusted project's checkout, or in another
        // worktree of its repository, loads none of that checkout's settings.
        const checkoutUntrusted =
          projectSettingsUntrustedOf({
            project: coordinatorProject,
            failed: threadFolderProjectRead.failed,
          }) ||
          (yield* checkoutUntrustedForCwd(
            cwd,
            Option.isSome(serverConfig) ? serverConfig.value.baseDir : undefined,
          ).pipe(Effect.provideService(ProjectStore.ProjectStoreV2, projects)));
        // Set only for drivers that act on it, so a trust change leaves others' sessions alone.
        const projectSettingsUntrusted = checkoutUntrusted && checkoutTrustCoversDriver(driver);
        // Folder trust can start local programs. Exclude conversations the
        // owner restricted even when the selected provider cannot enforce no-shell.
        const mayTrustProjectRoot =
          driver === "acpRegistry" &&
          !advisorChild &&
          !checkoutUntrusted &&
          !threadFolderProjectRead.failed &&
          coordinatorProject?.workspaceRoot === cwd &&
          !isAutomatedProject(coordinatorProject) &&
          !(
            threadIsConversation(input.thread) &&
            projectKeepsConversationsNarrow(coordinatorProject)
          ) &&
          !(Option.isSome(serverConfig) && isScratchWorkspaceRoot(serverConfig.value.baseDir, cwd));
        const repositoryGitHub =
          narrow || advisorChild
            ? undefined
            : yield* resolveLogin(cwd, settings.github.hosts).pipe(
                Effect.mapError(
                  (cause) =>
                    new RuntimePolicyResolveError({
                      projectId: input.thread.projectId,
                      providerInstanceId: input.modelSelection.instanceId,
                      cause,
                    }),
                ),
              );
        // Never a missing project folder: a write there would create it. A thread in its
        // own worktree is checked here, since only project-folder threads were above.
        const narrowProjectRoot = coordinatorProject?.workspaceRoot ?? null;
        const narrowWritableRoot =
          !narrow || narrowProjectRoot === null || missingProjectFolder !== undefined
            ? cwd
            : localProject === null && Option.isSome(serverConfig) && coordinatorProject
              ? // The assistant's app folder, never the bound checkout: a missing project
                // folder must not widen the boundary to a repository (1687 AC-05).
                yield* Effect.tryPromise({
                  try: () =>
                    resolveRunFolder(serverConfig.value.baseDir, {
                      id: coordinatorProject.projectId,
                      workspaceRoot: narrowProjectRoot,
                    }),
                  catch: (cause) => resolveError(String(cause)),
                }).pipe(
                  Effect.map(
                    (folder) => folder.missingProjectFolder?.runFolder ?? narrowProjectRoot,
                  ),
                )
              : narrowProjectRoot;
        const projectAdditionalDirectories = yield* Effect.gen(function* () {
          if (narrow) return [] as ReadonlyArray<string>;
          const left = input.thread.leftProject ?? null;
          const folderProject =
            left === null
              ? coordinatorProject
              : yield* projects.get(left.projectId).pipe(
                  Effect.orElseSucceed(() => Option.none()),
                  Effect.map((found) =>
                    Option.isSome(found) && found.value.deletedAt === null ? found.value : null,
                  ),
                );
          if (folderProject === null) return [] as ReadonlyArray<string>;
          return yield* resolvePolicyProjectAdditionalDirectories({
            fs: fileSystemOpt,
            path: pathOpt,
            baseDir: Option.isSome(serverConfig) ? serverConfig.value.baseDir : undefined,
            project: folderProject,
            cwd,
            leftProject: left,
            missingProjectFolder: missingProjectFolder !== undefined,
          });
        });
        return ProviderAdapterV2RuntimePolicy.make({
          ...(repositoryGitHub === undefined ? {} : { repositoryGitHub }),
          runtimeMode: providerRuntimeMode(input.thread.runtimeMode, supportedRuntimeModes),
          interactionMode: input.thread.interactionMode,
          isCoordinator:
            coordinatorProject?.workspaceSettings?.coordinatorThreadId === input.thread.id,
          cwd,
          ...(mayTrustProjectRoot ? { userProjectRoot: cwd } : {}),
          // An advisor only reads: the provider's read-only sandbox where it
          // has one, and nothing to approve because nothing may be written.
          ...(advisorChild
            ? {
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              }
            : {}),
          agentInstructions: withServiceInstructions(
            resolveAgentInstructions({
              globalInstructions: settings.agentInstructions,
              projectInstructions: projectOverrides?.agentInstructions,
            }),
            currentCliName(),
          ),
          // Adapters add it only for a thread that has the studio-code tools.
          ...(guidance === null ? {} : { advisorGuidance: guidance }),
          ...(claudeAdvisor === undefined ? {} : { claudeAdvisor }),
          claudeWorkflowMode: projectOverrides?.claudeWorkflowMode ?? settings.claudeWorkflowMode,
          responseStyle: projectOverrides?.responseStyle ?? settings.responseStyle,
          preferSpecWithCodeBrowser: settings.preferSpecWithCodeBrowser,
          manualWorktreesBlocked,
          // The boundary is the assistant's own folder even when the thread
          // carries another checkout, so a bound worktree never widens it.
          ...(narrow
            ? {
                noShell: {
                  // Never the missing path: writes there would create it.
                  writableRoot: narrowWritableRoot,
                },
              }
            : {}),
          ...(projectSettingsUntrusted ? { projectSettingsUntrusted: true as const } : {}),
          ...(projectAdditionalDirectories.length > 0 ? { projectAdditionalDirectories } : {}),
          ...(missingProjectFolder === undefined ? {} : { missingProjectFolder }),
        });
      }),
    });
  }),
);

export { isInsideFolder, projectSettingsUntrustedOf } from "./checkoutTrustForCwd.ts";

export function layerWithOverride(
  override: RuntimePolicyV2Override,
): Layer.Layer<RuntimePolicyV2, never, RuntimePolicyV2> {
  return Layer.effect(
    RuntimePolicyV2,
    Effect.gen(function* () {
      const base = yield* RuntimePolicyV2;
      return {
        resolve: (input) =>
          base.resolve(input).pipe(
            Effect.map((policy) =>
              ProviderAdapterV2RuntimePolicy.make({
                ...policy,
                ...(override.cwd === undefined || override.cwd === policy.cwd
                  ? {}
                  : { cwd: override.cwd, repositoryGitHub: undefined }),
                ...(override.approvalPolicy === undefined
                  ? {}
                  : { approvalPolicy: override.approvalPolicy }),
                ...(override.sandboxPolicy === undefined
                  ? {}
                  : { sandboxPolicy: override.sandboxPolicy }),
                ...(override.reasoningEffort === undefined
                  ? {}
                  : { reasoningEffort: override.reasoningEffort }),
              }),
            ),
          ),
      } satisfies RuntimePolicyV2Shape;
    }),
  );
}

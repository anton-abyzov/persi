import { OrchestratorMcpFailure, parseModApproveRequestId } from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";

import {
  cancelSupersededModCards,
  recordModApprovalCard,
} from "../../../mods/ModApprovalRequests.ts";
import * as StudioMods from "../../../mods/StudioMods.ts";
import { randomUuidV4 } from "../../../orchestration-v2/RandomUuid.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as Access from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import { ModsToolkit } from "./tools.ts";

const failure = (
  message: string,
  code: "invalid_request" | "capability_denied" = "invalid_request",
) => new OrchestratorMcpFailure({ code, message });

const WAIT_NOTE =
  "The approval card is in this thread. Nothing runs until a person approves it there. End your turn; their answer arrives as your next message.";

/**
 * Checks the proposal, saves it as pending and shows its approval card in the
 * calling thread. It returns at once and never reports an approval: only the
 * person's answer on the card approves.
 */
export const proposeMod = Effect.fn("mcp.mods.propose")(function* (input: {
  readonly name: string;
  readonly manifest: Readonly<Record<string, unknown>>;
  readonly source: string;
  readonly scope: "machine" | "project";
}) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const thread = scope.thread;
  if (thread === undefined) {
    return yield* failure(
      "Proposing a mod needs an agent running inside a Persi thread.",
      "capability_denied",
    );
  }
  const threads = yield* ThreadManagement.ThreadManagementService;
  const records = yield* threads
    .getThreadRecords(thread.threadId, ["runs", "runtimeRequests"], {
      turnItemTypes: [],
      messageRoles: [],
    })
    .pipe(Effect.mapError(() => failure("The calling thread could not be read.")));
  // Checked before anything is written: without a live turn there is no card to approve on.
  const run = ThreadManagement.latestActiveRun(records);
  if (
    run === undefined ||
    run.rootNodeId === null ||
    run.providerInstanceId !== thread.providerInstanceId
  ) {
    return yield* failure("Showing the approval card needs a live turn of this thread.");
  }
  // A project mod is written into the project's own folder, in its repository.
  // That is a change to files the thread was not let make by itself, or to a
  // checkout the thread does not work in.
  if (input.scope === "project") {
    const { limits } = yield* loadCaller();
    const instead =
      'Propose it with scope "machine" (the default) instead: it is saved on this machine only, and the person can commit its folder to .specweave/mods themselves.';
    if (limits.interactionMode === "plan") {
      return yield* failure(
        `Plan mode cannot write a mod into the project's repository. ${instead}`,
        "capability_denied",
      );
    }
    if (limits.runtimeMode === "approval-required") {
      return yield* failure(
        `This thread asks before it changes files, so it cannot write a mod into the project's repository. ${instead}`,
        "capability_denied",
      );
    }
    if (records.thread.worktreePath !== null) {
      return yield* failure(
        `This thread works in a worktree, and a project mod is written into the project's own folder, outside it. ${instead}`,
        "capability_denied",
      );
    }
  }
  const mods = yield* StudioMods.StudioMods;
  const proposal = yield* mods
    .propose({
      name: input.name,
      // The calling thread's own project, as the machine knows it: never a
      // project the caller names, and never the folder it happens to work in.
      ...(input.scope === "project" ? { projectId: records.thread.projectId } : {}),
      // One serialization: the same text is written, hashed and approved. Indented
      // because a person may read mod.json on disk.
      // @effect-diagnostics-next-line preferSchemaOverJson:off
      manifestText: `${JSON.stringify(input.manifest, null, 2)}\n`,
      source: input.source,
    })
    .pipe(Effect.mapError((error) => failure(error.detail)));
  if (!proposal.written) {
    return {
      status: "invalid" as const,
      problems: proposal.problems,
      note: "Nothing was written and no card was shown. Fix these and call mod_propose again.",
    };
  }
  const { mod } = proposal;
  const described = {
    name: mod.name,
    sha256: mod.sha256,
    permissions: mod.permissions,
    scope: mod.project === undefined ? ("machine" as const) : ("project" as const),
    ...(mod.project === undefined
      ? {}
      : {
          project: mod.project.title,
          // The agent wrote these files; the path lets it commit them.
          folder: proposal.folder,
          share:
            "Commit this folder so teammates get the mod. Each of them approves it on their own machine; your approval never travels with the repository.",
        }),
  };
  if (mod.status === "approved") {
    return {
      ...described,
      status: "unchanged" as const,
      note: "These exact contents were already approved on this machine, so there is nothing to ask.",
    };
  }
  // The same contents proposed again while their card still waits: that card stands.
  const waiting = records.runtimeRequests.find((request) => {
    const card = parseModApproveRequestId(request.id);
    return (
      request.status === "pending" &&
      card?.name === mod.name &&
      card.projectId === mod.project?.id &&
      card.sha256 === mod.sha256
    );
  });
  if (waiting !== undefined) {
    return {
      ...described,
      status: "asked" as const,
      approvalRequestId: waiting.id,
      note: WAIT_NOTE,
    };
  }
  // Cards of this mod at other contents can no longer approve anything: close them.
  yield* cancelSupersededModCards({
    threads,
    threadId: thread.threadId,
    name: mod.name,
    projectId: mod.project?.id,
    sha256: mod.sha256,
    pendingRequestIds: records.runtimeRequests
      .filter((request) => request.status === "pending")
      .map((request) => request.id),
  });
  const approvalRequestId = yield* recordModApprovalCard({
    threads,
    threadId: thread.threadId,
    runId: run.id,
    nodeId: run.rootNodeId,
    nonce: yield* randomUuidV4,
    mod,
  }).pipe(
    Effect.mapError(() =>
      failure(
        "The mod was saved as pending, but its approval card could not be shown. The person can review it in Settings > Mods.",
      ),
    ),
  );
  return {
    ...described,
    status: "asked" as const,
    approvalRequestId,
    ...(mod.status === "changed"
      ? {
          replaced:
            "A mod of this name was approved at other contents. It is paused until the person approves these.",
        }
      : {}),
    note: WAIT_NOTE,
  };
});

export const layer = Access.toLayer(ModsToolkit, {
  // Writes only a pending mod and shows the card in the caller's own thread.
  mod_propose: Access.actsAsCaller((input) => proposeMod(input)),
});

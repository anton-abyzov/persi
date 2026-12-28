import {
  NonNegativeInt,
  OrchestratorMcpFailure,
  OrchestratorMcpMachineListInput,
  OrchestratorMcpMachineListResult,
  StandbyRearmReason,
} from "@specweave-studio/contracts";
import { Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const MachineListTool = Tool.make("studio_machine_list", {
  description:
    'List the owner\'s other machines, worker access, matching project, providers, models and platform. Status "ready" permits launches from here. Absent iosSimulators or xcodeBuild means unknown. Pass needs for Simulator or Xcode work. Launch with studio_thread_launch {machine:"<id or label>"}, then studio_thread_read/wait/send/interrupt {machine} or studio_threads_wait for several. Approved OAuth and static-token MCP clients share these tools within their access. Read-only clients can list, read and wait. For grant_expired, only the user can reauthorize this pair. On this sender open Settings > Machines, open the destination card and use the button on the outgoing row ("Its access ran out."): Ask <destination>, then Allow… on the destination, or Set up…. Without a button, open Settings > Machines on the destination and choose Allow… on this sender\'s card. Both need Manage access. There is no code to look for on any screen. Allow… on the incoming row controls the reverse direction. The destination controls scope in Settings > Machines > Who can run work here. A ready pair can still refuse a relayed thread at its cumulative hop limit. Renewing another pair does not reset that count. projectScope "linked" or "listed" means that machine lets this one use only some of its projects: it refuses studio_project_add_to_machine, and status "project_not_in_grant" means this project is not among them, so tell the user before planning work there (they widen it on that machine in Settings > Machines > Who can run work here). projectWorkerMachines lists the machines the user chose for this project\'s workers, in the order a launch without machine tries them ("local" is this machine); a machine that cannot take the thread is skipped, and placement in the launch result says where it went. incoming lists machines that run work on this one but that this one may not use yet: to start a session on, fetch a file from or move a thread to one, quote its allow step to the user (one click on that machine) and end your turn. When machines and incoming are empty, point to Settings > Machines > Add a machine. A rented Linux VPS joins the same way. Never offer to launch agent sessions in a provider cloud.',
  parameters: OrchestratorMcpMachineListInput,
  success: OrchestratorMcpMachineListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "List worker machines")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true);

const ClaimEpochInput = Schema.Struct({
  logicalProjectId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  epoch: NonNegativeInt,
  threadIds: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMaxLength(256))).check(Schema.isMaxLength(50)),
  ),
  /** Also register this machine as the caller's standby, under the owner's re-arm consent here. */
  standby: Schema.optional(
    Schema.Struct({ chainId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)) }),
  ),
});

const ClaimEpochResult = Schema.Struct({
  logicalProjectId: Schema.String,
  accepted: Schema.Boolean,
  epoch: NonNegativeInt,
  origins: Schema.Array(
    Schema.Struct({
      threadId: Schema.String,
      coordinatorEnvironmentId: Schema.NullOr(Schema.String),
    }),
  ),
  /** Present when the claim asked for a standby registration. */
  standby: Schema.optional(
    Schema.Struct({
      armed: Schema.Boolean,
      code: Schema.optional(StandbyRearmReason),
      message: Schema.optional(Schema.String.check(Schema.isMaxLength(1000))),
    }),
  ),
});

/** Called between Persi machines when a coordinator takes over; agents never need it. */
const ClaimEpochTool = Tool.make("studio_coordinator_claim_epoch", {
  description:
    "Internal, between Persi machines. A machine that took over as a linked project's coordinator claims its epoch here. Agents never call this.",
  parameters: ClaimEpochInput,
  success: ClaimEpochResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Claim coordinator epoch")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, false);

export const MachinesToolkit = Toolkit.make(MachineListTool, ClaimEpochTool);

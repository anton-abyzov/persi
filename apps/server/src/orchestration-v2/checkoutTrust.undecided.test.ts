/**
 * A project an agent, a token or the CLI registered while its folder was no
 * clone is marked `checkoutTrustUndecided`: nobody chose. The server sets the
 * mark at creation, no settings patch can set it, and the person's own trust
 * choice clears it, so a later clone into the folder turns it untrusted only
 * while nobody has decided.
 */
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_PROJECT_WORKSPACE_SETTINGS,
  EventId,
  ProjectId,
  type ProjectWorkspacePatch,
  type ProjectWorkspaceSettings,
} from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";

import { type ProjectCommand, planProjectCommand } from "./ProjectCommands.ts";
import type { ProjectRow } from "./ProjectStore.ts";

const now = DateTime.makeUnsafe("2026-12-24T00:00:00.000Z");
const projectId = ProjectId.make("project-undecided");

const settingsOf = (command: ProjectCommand, project?: ProjectRow) => {
  const result = planProjectCommand({
    command,
    state: { project, workspaceOwner: undefined },
    eventId: EventId.make("event:undecided"),
    now,
  });
  if (Result.isFailure(result)) assert.fail(`rejected: ${String(result.failure.message)}`);
  return (Result.getOrThrow(result).payload as { workspaceSettings?: Record<string, unknown> })
    .workspaceSettings;
};

const create = (fields: { untrustedCheckout?: boolean; checkoutTrustUndecided?: boolean }) =>
  ({
    type: "project.create",
    commandId: CommandId.make("cmd-undecided"),
    projectId,
    title: "Undecided",
    workspaceRoot: "/tmp/undecided",
    ...fields,
  }) as ProjectCommand;

const row = (settings: Partial<ProjectWorkspaceSettings>): ProjectRow =>
  ({
    projectId,
    title: "Undecided",
    workspaceRoot: "/tmp/undecided",
    defaultModelSelection: null,
    defaultThreadEnvMode: null,
    autoPull: false,
    faviconPath: null,
    projectIcon: null,
    scripts: [],
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:00:00.000Z",
    deletedAt: null,
    workspaceSettings: { ...DEFAULT_PROJECT_WORKSPACE_SETTINGS, revision: 3, ...settings },
  }) as ProjectRow;

const update = (workspaceSettings: Partial<ProjectWorkspacePatch> & Record<string, unknown>) =>
  ({
    type: "project.meta.update",
    commandId: CommandId.make("update-undecided"),
    projectId,
    workspaceSettings: { expectedRevision: 3, ...workspaceSettings },
  }) as ProjectCommand;

describe("checkoutTrustUndecided", () => {
  it("is set at creation for a judged caller's folder that is no clone", () => {
    assert.propertyVal(
      settingsOf(create({ checkoutTrustUndecided: true })),
      "checkoutTrustUndecided",
      true,
    );
    // A clone starts untrusted, which is decided; the person's own folder is not marked.
    const clone = settingsOf(create({ untrustedCheckout: true, checkoutTrustUndecided: true }));
    assert.propertyVal(clone, "trustCheckoutSettings", false);
    assert.notProperty(clone, "checkoutTrustUndecided");
    assert.notProperty(settingsOf(create({})), "checkoutTrustUndecided");
    assert.notProperty(settingsOf(create({})), "trustCheckoutSettings");
  });

  it("cannot be set by a settings patch", () => {
    const settings = settingsOf(update({ goal: "Ship", checkoutTrustUndecided: true }), row({}));
    assert.notProperty(settings, "checkoutTrustUndecided");
  });

  it("is cleared when the person sets the switch, and kept by other edits", () => {
    const undecided = row({ checkoutTrustUndecided: true });
    const trusted = settingsOf(update({ trustCheckoutSettings: true }), undecided);
    assert.notProperty(trusted, "checkoutTrustUndecided");
    assert.propertyVal(trusted, "trustCheckoutSettings", true);
    assert.notProperty(
      settingsOf(update({ trustCheckoutSettings: false }), undecided),
      "checkoutTrustUndecided",
    );
    assert.propertyVal(
      settingsOf(update({ goal: "Ship" }), undecided),
      "checkoutTrustUndecided",
      true,
    );
  });

  const moved = (
    checkoutTrustMove: "untrusted" | "undecided" | "person",
    settings: Partial<ProjectWorkspaceSettings>,
  ) =>
    settingsOf(
      {
        type: "project.meta.update",
        commandId: CommandId.make("move-undecided"),
        projectId,
        workspaceRoot: "/tmp/elsewhere",
        checkoutTrustMove,
      } as ProjectCommand,
      row(settings),
    );

  it("is set by a judged caller's folder move, which drops an earlier trust", () => {
    assert.propertyVal(moved("undecided", {}), "checkoutTrustUndecided", true);
    // The person trusted the old checkout, not the folder an agent chose.
    const wasTrusted = moved("undecided", { trustCheckoutSettings: true });
    assert.notProperty(wasTrusted, "trustCheckoutSettings");
    assert.propertyVal(wasTrusted, "checkoutTrustUndecided", true);
    // An explicit "off" stays off: the move writes no settings.
    assert.isUndefined(moved("undecided", { trustCheckoutSettings: false }));
  });

  it("turns the switch off when a judged caller moves an untrusted project", () => {
    for (const settings of [
      {},
      { trustCheckoutSettings: true },
      { checkoutTrustUndecided: true },
      { trustCheckoutSettings: false, checkoutTrustUndecided: true },
    ] as const) {
      const off = moved("untrusted", settings);
      assert.propertyVal(off, "trustCheckoutSettings", false);
      assert.notProperty(off, "checkoutTrustUndecided");
    }
    // Already off: the move writes no settings.
    assert.isUndefined(moved("untrusted", { trustCheckoutSettings: false }));
  });

  it("is cleared by the person's own folder move, which keeps the switch", () => {
    const settled = moved("person", { checkoutTrustUndecided: true });
    assert.isDefined(settled);
    assert.notProperty(settled, "checkoutTrustUndecided");
    assert.notProperty(settled, "trustCheckoutSettings");
    // A decided project's move writes no settings: the switch stays as it was.
    for (const trustCheckoutSettings of [true, false])
      assert.isUndefined(moved("person", { trustCheckoutSettings }));
  });
});

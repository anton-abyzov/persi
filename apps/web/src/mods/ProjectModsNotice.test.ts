import type { ModEntry } from "@specweave-studio/contracts";
import { assert, describe, it } from "vite-plus/test";

import { modPaneOrigin, useModsStore } from "./modsStore";
import { projectModGroups, projectModsAnchor, projectModsNotice } from "./ProjectModsNotice";

const atlas = { id: "project:atlas", title: "Atlas" };
const borealis = { id: "project:borealis", title: "Borealis" };
const mod = (name: string, overrides: Partial<ModEntry> = {}): ModEntry => ({
  name,
  status: "pending",
  permissions: [],
  problems: [],
  sha256: "a".repeat(64),
  ...overrides,
});

describe("project mods in Settings", () => {
  it("groups by project and leaves machine mods and starters out", () => {
    const groups = projectModGroups([
      mod("mine"),
      mod("quota-gauge", { starter: true }),
      mod("team-pane", { project: atlas }),
      mod("their-pane", { project: borealis }),
      mod("standup", { project: atlas }),
    ]);
    assert.deepEqual(
      groups.map((group) => [group.project.title, group.mods.map((entry) => entry.name)]),
      [
        ["Atlas", ["team-pane", "standup"]],
        ["Borealis", ["their-pane"]],
      ],
    );
    assert.equal(projectModsAnchor("project:a b/c"), "project-mods-project-a-b-c");
  });
});

describe("project mods notice", () => {
  it("counts the project's mods and those that wait, and only for that project", () => {
    const mods = [
      mod("mine"),
      mod("team-pane", { project: atlas }),
      mod("standup", { project: atlas, status: "approved" }),
      mod("edited", { project: atlas, status: "changed", sha256: "b".repeat(64) }),
      mod("their-pane", { project: borealis }),
    ];
    const notice = projectModsNotice(mods, atlas.id);
    assert.deepEqual(
      { project: notice?.project, total: notice?.total, waiting: notice?.waiting },
      { project: "Atlas", total: 3, waiting: 2 },
    );
    assert.isNull(projectModsNotice(mods, "project:none"));
  });

  it("stays quiet when nothing waits, and speaks again when contents change", () => {
    const settled = [
      mod("standup", { project: atlas, status: "approved" }),
      mod("off", { project: atlas, status: "disabled" }),
      mod("broken", { project: atlas, status: "invalid" }),
    ];
    assert.isNull(projectModsNotice(settled, atlas.id));
    const before = projectModsNotice([mod("team-pane", { project: atlas })], atlas.id);
    const after = projectModsNotice(
      [mod("team-pane", { project: atlas, sha256: "c".repeat(64) })],
      atlas.id,
    );
    assert.notEqual(before?.key, after?.key, "a dismissal covers only the contents it saw");
  });
});

describe("mod pane origin", () => {
  it("names the project of a project mod's pane, and only the host sets it", () => {
    assert.equal(modPaneOrigin("team-pane", undefined), "From the team-pane mod");
    assert.equal(
      modPaneOrigin("team-pane", "Atlas"),
      "From the team-pane mod, shared by the project Atlas",
    );
    const channel = {
      runCommand: () => {},
      press: () => {},
      pressStat: () => {},
      closePane: () => {},
    };
    const store = useModsStore.getState();
    store.attach("team-pane", channel, "Atlas");
    assert.equal(useModsStore.getState().projects["team-pane"], "Atlas");
    // The same name attached again as a machine mod carries no project.
    store.attach("team-pane", channel);
    assert.isUndefined(useModsStore.getState().projects["team-pane"]);
    store.attach("team-pane", channel, "Atlas");
    store.detach("team-pane");
    assert.isUndefined(useModsStore.getState().projects["team-pane"]);
  });
});

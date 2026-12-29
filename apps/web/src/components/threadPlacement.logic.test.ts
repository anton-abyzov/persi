import type { EnvironmentThreadShell } from "@specweave-studio/client-runtime/state/models";
import { ProjectId } from "@specweave-studio/contracts";
import { expect, it } from "vite-plus/test";

import { threadPlacement } from "./threadPlacement.logic";

const project = {
  id: ProjectId.make("atlas"),
  workspaceSettings: { coordinatorThreadId: "coord" },
} as unknown as NonNullable<Parameters<typeof threadPlacement>[1]>;
const thread = (id: string, over: object = {}) =>
  ({
    id,
    environmentId: "host",
    projectId: "atlas",
    movedTo: null,
    createdBy: "user",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    ...over,
  }) as unknown as EnvironmentThreadShell;
const child = (parent: string) => ({
  createdBy: "agent",
  lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
});
const place = (item: EnvironmentThreadShell) => threadPlacement(item, project, () => undefined);

it("offers the other place for a person's thread and for a coordinator's worker", () => {
  expect(place(thread("mine"))).toEqual({ shownInChats: true });
  expect(place(thread("mine", { listing: "project" }))).toEqual({ shownInChats: false });
  expect(place(thread("worker", child("coord")))).toEqual({ shownInChats: false });
  expect(place(thread("worker", { ...child("coord"), listing: "chats" }))).toEqual({
    shownInChats: true,
  });
});

it("keeps offering it for a placed worker whose coordinator was replaced", () => {
  const worker = child("previous-coordinator");
  expect(place(thread("worker", { ...worker, listing: "project" }))).toEqual({
    shownInChats: false,
  });
  expect(place(thread("worker", worker))).toBeNull();
});

it("offers nothing for a thread that belongs to something else", () => {
  expect(place(thread("coord"))).toBeNull();
  expect(place(thread("helper", child("mine")))).toBeNull();
  expect(place(thread("advisor", { source: { purpose: "advisor" } }))).toBeNull();
  expect(place(thread("gone", { movedTo: { threadId: "x" } }))).toBeNull();
});

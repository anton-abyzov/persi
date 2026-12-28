// @vitest-environment jsdom
// The notice with the real approval card in it: what a person reads after an answer is true.
import type { EnvironmentId, ModInstallLinkResult } from "@specweave-studio/contracts";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { ModInstallNotice } from "./ModInstallNotice";

const SLUG = "review-queue";
const SHA = "a".repeat(64);
const MACHINE = "host" as EnvironmentId;

const state = vi.hoisted(() => {
  const sha256 = "a".repeat(64);
  const refresh = () => {};
  return {
    install: vi.fn(),
    approve: vi.fn(),
    toast: vi.fn(),
    refresh,
    // The mod as its machine lists it and as the card reads it: pending, at the link's hash.
    list: { data: { mods: [{ name: "review-queue", sha256, status: "pending" }] }, refresh },
    read: {
      data: {
        name: "review-queue",
        sha256,
        version: "1.0.0",
        description: "Pane listing sessions that wait for review",
        permissions: ["threads:read"],
        source: "export function register() {}\n",
        problems: [],
      },
      refresh,
    },
    none: { data: null, refresh },
  };
});
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => () => undefined }));
vi.mock("../components/ui/toast", () => ({ toastManager: { add: state.toast } }));
vi.mock("../components/chat/CardAnswerNote", () => ({
  PersonOnlyTailnetNote: () => null,
  usePersonOnlyAcceptBlockFor: () => null,
}));
vi.mock("../state/environments", () => ({ usePrimaryEnvironmentId: () => "host" }));
vi.mock("../state/query", () => ({
  useEnvironmentQuery: (query: unknown) => (query === null ? state.none : state.read),
}));
vi.mock("../state/server", () => ({
  serverEnvironment: {
    installModFromLink: "install",
    approveMod: "approve",
    modsRead: () => "read",
  },
}));
vi.mock("../state/session", () => ({ useEnvironmentCardAnswerPresence: () => "person" }));
vi.mock("../state/threads", () => ({ threadEnvironment: { respondToUserInput: "respond" } }));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (command === "install" ? state.install : state.approve),
}));
vi.mock("../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => () => Promise.reject(new Error("no thread")),
}));
vi.mock("./ModPaneTab", () => ({ revealModPane: () => {}, useModPanePlacement: () => null }));
vi.mock("./ModsHost", () => ({
  useModsList: () => state.list,
  useModsSupport: () => ({ support: "supported", serverVersion: "1.0.0" }),
}));
vi.mock("./modsStore", () => ({
  useModsStore: (select: (store: unknown) => unknown) =>
    select({ panes: [], commands: [], channels: {} }),
}));

const answer = (result: ModInstallLinkResult) => AsyncResult.success(result);
const review = (flags: { saved?: boolean; created?: boolean }) =>
  answer({ status: "review", name: SLUG, sha256: SHA, ...flags });

let root: Root;
const onClose = vi.fn();
const press = (text: string) =>
  act(async () =>
    [...document.querySelectorAll("button")].find((each) => each.textContent === text)!.click(),
  );
const card = () => document.querySelector("[data-mod-approval-card]");
const STAYS = "The mod stays pending and does not run.";
const open = () =>
  act(async () =>
    root.render(
      <ModInstallNotice environmentId={MACHINE} slug={SLUG} sha256={SHA} onClose={onClose} />,
    ),
  );

beforeEach(() => {
  state.install.mockReset();
  state.approve.mockReset();
  state.toast.mockReset();
  onClose.mockReset();
  // The window takes a closed notice away, as its queue does.
  onClose.mockImplementation(() => root.render(null));
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

it("shows the mod's own description, permission and hash on the real card", async () => {
  state.install.mockResolvedValueOnce(review({ saved: true, created: true }));
  await open();
  expect(card()?.textContent).toContain("Pane listing sessions that wait for review");
  expect(card()?.textContent).toContain(SHA);
  expect(card()?.textContent).toContain("Needs your review");
  expect(card()?.textContent).toContain("Saved on this machine only.");
});

it("never says a mod stays pending whose folder the decline removed", async () => {
  state.install.mockResolvedValueOnce(review({ saved: true, created: true }));
  state.install.mockResolvedValueOnce(answer({ status: "discarded", name: SLUG, removed: true }));
  await open();
  await press("Decline");
  expect(state.install).toHaveBeenLastCalledWith({
    environmentId: MACHINE,
    input: { slug: SLUG, sha256: SHA, discard: true },
  });
  expect(document.body.textContent).not.toContain(STAYS);
  expect(card()).toBeNull();
  expect(state.toast).toHaveBeenCalledWith({
    type: "info",
    title: `${SLUG} was not installed`,
    description: "Its files were removed from your mods folder again.",
  });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("says a declined mod stays pending only when its folder stays", async () => {
  state.install.mockResolvedValueOnce(review({ saved: true }));
  await open();
  await press("Decline");
  expect(card()?.textContent).toContain(STAYS);
  expect(card()?.textContent).toContain("Declined");
  expect(state.install).toHaveBeenCalledTimes(1);
  expect(onClose).not.toHaveBeenCalled();
});

it("approves exactly the card's contents from the real card", async () => {
  state.install.mockResolvedValueOnce(review({ saved: true, created: true }));
  state.approve.mockResolvedValueOnce(AsyncResult.success(undefined));
  await open();
  await press("Approve");
  expect(state.approve).toHaveBeenCalledWith({
    environmentId: MACHINE,
    input: { name: SLUG, sha256: SHA },
  });
  expect(document.body.textContent).not.toContain(STAYS);
  await press("Close");
  expect(state.install).toHaveBeenCalledTimes(1);
});

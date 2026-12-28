// @vitest-environment jsdom
import {
  type EnvironmentId,
  MOD_APPROVE_DECLINE,
  MOD_APPROVE_LABEL,
  type ModInstallLinkResult,
} from "@specweave-studio/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { ModInstallNotice } from "./ModInstallNotice";

const state = vi.hoisted(() => ({
  install: vi.fn(),
  approve: vi.fn(),
  navigate: vi.fn(),
  toast: vi.fn(),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => state.navigate }));
vi.mock("../components/ui/toast", () => ({ toastManager: { add: state.toast } }));
vi.mock("../state/server", () => ({
  serverEnvironment: { installModFromLink: "install", approveMod: "approve" },
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (command === "install" ? state.install : state.approve),
}));
// The card itself reads the mod from its machine; here it only passes the person's answer on.
vi.mock("./ModApprovalCard", () => ({
  ModApprovalCard: (props: {
    item: { requestId: string; status: string };
    onAnswer: (label: string) => Promise<string | null>;
  }) => (
    <div data-card={props.item.requestId} data-status={props.item.status}>
      <button onClick={() => void props.onAnswer(MOD_APPROVE_LABEL)}>Approve</button>
      <button onClick={() => void props.onAnswer(MOD_APPROVE_DECLINE)}>Decline</button>
    </div>
  ),
}));

const SLUG = "review-queue";
const SHA = "a".repeat(64);
const MINE = "b".repeat(64);
const MACHINE = "host" as EnvironmentId;
const LINK = { environmentId: MACHINE, input: { slug: SLUG, sha256: SHA } };
const DISCARD = { environmentId: MACHINE, input: { slug: SLUG, sha256: SHA, discard: true } };

const answer = (result: ModInstallLinkResult) => AsyncResult.success(result);
const review = (flags: { saved?: boolean; created?: boolean } = {}) =>
  answer({ status: "review", name: SLUG, sha256: SHA, ...flags });

let root: Root;
const onClose = vi.fn();
const button = (text: string) =>
  [...document.querySelectorAll("button")].find((each) => each.textContent === text);
const press = (text: string) => act(async () => button(text)!.click());
const pressEscape = () =>
  act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
const clickBeside = () =>
  act(async () => {
    const backdrop = document.querySelector<HTMLElement>('[data-slot="dialog-backdrop"]')!;
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      backdrop.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
    }
  });
const card = () => document.querySelector<HTMLElement>("[data-card]");
const discards = () => state.install.mock.calls.filter(([call]) => call.input.discard === true);
const open = () =>
  act(async () =>
    root.render(
      <ModInstallNotice environmentId={MACHINE} slug={SLUG} sha256={SHA} onClose={onClose} />,
    ),
  );

beforeEach(() => {
  for (const mock of Object.values(state)) mock.mockReset();
  onClose.mockReset();
  // What the machine answers to `discard`.
  state.install.mockResolvedValue(answer({ status: "discarded", name: SLUG, removed: true }));
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

it("asks the machine once and shows the card of exactly the link's mod", async () => {
  state.install.mockResolvedValueOnce(review({ saved: true, created: true }));
  await open();
  expect(state.install).toHaveBeenCalledTimes(1);
  expect(state.install).toHaveBeenCalledWith(LINK);
  expect(card()?.dataset.card).toContain(SLUG);
  expect(card()?.dataset.card).toContain(SHA);
  expect(card()?.dataset.status).toBe("waiting");
  expect(document.body.textContent).toContain("Downloaded from verified-skill.com.");
  expect(onClose).not.toHaveBeenCalled();
});

it("has a folder the link made taken away once when the notice is closed", async () => {
  state.install.mockResolvedValueOnce(review({ saved: true, created: true }));
  await open();
  await press("Close");
  expect(discards()).toEqual([[DISCARD]]);
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(state.approve).not.toHaveBeenCalled();
});

it("has it taken away once when declined, says so and closes", async () => {
  state.install.mockResolvedValueOnce(review({ saved: true, created: true }));
  await open();
  await press("Decline");
  expect(discards()).toEqual([[DISCARD]]);
  expect(state.toast).toHaveBeenCalledWith({
    type: "info",
    title: `${SLUG} was not installed`,
    description: "Its files were removed from your mods folder again.",
  });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("claims no state for a declined mod the machine kept", async () => {
  // Approved or turned off in Settings while the notice was open: the folder stays.
  state.install.mockResolvedValueOnce(review({ saved: true, created: true }));
  state.install.mockResolvedValueOnce(answer({ status: "discarded", name: SLUG, removed: false }));
  await open();
  await press("Decline");
  expect(state.toast).toHaveBeenCalledTimes(1);
  expect(state.toast).toHaveBeenCalledWith({
    type: "info",
    title: `${SLUG} was kept`,
    description: "Its files were left in your mods folder. Check its status in Settings > Mods.",
  });
  expect(discards()).toHaveLength(1);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("says the files are still there when the machine could not be asked to remove them", async () => {
  state.install.mockResolvedValueOnce(review({ saved: true, created: true }));
  state.install.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new Error("The connection was lost."))),
  );
  await open();
  await press("Decline");
  expect(state.toast).toHaveBeenCalledTimes(1);
  expect(state.toast).toHaveBeenCalledWith({
    type: "error",
    title: `${SLUG} could not be removed`,
    description:
      "This machine could not be asked to remove its files, so they are still in your mods folder. Check its status in Settings > Mods.",
  });
  expect(discards()).toHaveLength(1);
  expect(onClose).toHaveBeenCalledTimes(1);
});

// The two ways a dialog closes without a button.
const DISMISSALS: Array<[string, () => Promise<void>]> = [
  ["Escape", pressEscape],
  ["a click beside it", clickBeside],
];

it.each(DISMISSALS)(
  "has a folder the link made taken away once when closed by %s",
  async (_name, dismiss) => {
    state.install.mockResolvedValueOnce(review({ saved: true, created: true }));
    await open();
    await dismiss();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(discards()).toEqual([[DISCARD]]);
  },
);

it.each(DISMISSALS)(
  "takes nothing away when a replaced folder's notice is closed by %s",
  async (_name, dismiss) => {
    state.install.mockResolvedValueOnce(review({ saved: true }));
    await open();
    await dismiss();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(discards()).toEqual([]);
    expect(state.install).toHaveBeenCalledTimes(1);
  },
);

it("approves the card's name and hash and then takes nothing away", async () => {
  state.install.mockResolvedValueOnce(review({ saved: true, created: true }));
  state.approve.mockResolvedValueOnce(AsyncResult.success(undefined));
  await open();
  await press("Approve");
  expect(state.approve).toHaveBeenCalledTimes(1);
  expect(state.approve).toHaveBeenCalledWith({
    environmentId: MACHINE,
    input: { name: SLUG, sha256: SHA },
  });
  expect(card()?.dataset.status).toBe("completed");
  await press("Close");
  expect(discards()).toEqual([]);
  expect(state.install).toHaveBeenCalledTimes(1);
});

it("still has an unapproved folder taken away when approving failed", async () => {
  state.install.mockResolvedValueOnce(review({ saved: true, created: true }));
  state.approve.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new Error("It changed after you reviewed it."))),
  );
  await open();
  await press("Approve");
  expect(card()?.dataset.status).toBe("waiting");
  await press("Close");
  expect(discards()).toEqual([[DISCARD]]);
});

it.each([
  ["files that were in the folder already", review({ saved: false })],
  ["a folder the person agreed to replace", review({ saved: true })],
])("takes nothing away on close or decline for %s", async (_name, first) => {
  state.install.mockResolvedValueOnce(first);
  await open();
  await press("Decline");
  await press("Close");
  expect(discards()).toEqual([]);
  expect(state.install).toHaveBeenCalledTimes(1);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("says the files were there already when this link wrote none", async () => {
  state.install.mockResolvedValueOnce(review({ saved: false }));
  await open();
  expect(document.body.textContent).toContain("These exact files were already in your mods folder");
  expect(document.body.textContent).not.toContain("Downloaded from verified-skill.com.");
});

it("has a folder taken away that the machine made after the notice was closed", async () => {
  let arrive = (_result: unknown) => {};
  state.install.mockReturnValueOnce(
    new Promise((resolve) => {
      arrive = resolve;
    }),
  );
  await open();
  expect(document.body.textContent).toContain("Checking the mod on verified-skill.com");
  // The window takes a closed notice away, as its queue does.
  onClose.mockImplementation(() => root.render(null));
  await press("Close");
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(discards()).toEqual([]);
  await act(async () => arrive(review({ saved: true, created: true })));
  expect(discards()).toEqual([[DISCARD]]);
  expect(state.toast).not.toHaveBeenCalled();
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("takes nothing away for a late answer that made no folder", async () => {
  for (const late of [
    review({ saved: true }),
    answer({ status: "refused", message: "Nothing was saved." }),
    answer({ status: "replace", name: SLUG, sha256: SHA, existingSha256: MINE }),
  ]) {
    let arrive = (_result: unknown) => {};
    state.install.mockReturnValueOnce(
      new Promise((resolve) => {
        arrive = resolve;
      }),
    );
    await open();
    onClose.mockImplementation(() => root.render(null));
    await press("Close");
    await act(async () => arrive(late));
    expect(discards()).toEqual([]);
    expect(state.toast).not.toHaveBeenCalled();
  }
});

it("shows both hashes before a replacement and changes nothing for Keep mine", async () => {
  state.install.mockResolvedValueOnce(
    answer({ status: "replace", name: SLUG, sha256: SHA, existingSha256: MINE }),
  );
  await open();
  expect(card()).toBeNull();
  expect(document.body.textContent).toContain(MINE);
  expect(document.body.textContent).toContain(SHA);
  expect(document.body.textContent).toContain("Nothing was changed.");
  await press("Keep mine");
  expect(state.install).toHaveBeenCalledTimes(1);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("replaces only the folder the person saw, then shows the card and takes nothing away", async () => {
  state.install.mockResolvedValueOnce(
    answer({ status: "replace", name: SLUG, sha256: SHA, existingSha256: MINE }),
  );
  state.install.mockResolvedValueOnce(review({ saved: true }));
  await open();
  await press("Replace and review");
  expect(state.install).toHaveBeenCalledTimes(2);
  expect(state.install).toHaveBeenLastCalledWith({
    environmentId: MACHINE,
    input: { slug: SLUG, sha256: SHA, replace: MINE },
  });
  expect(card()?.dataset.card).toContain(SHA);
  await press("Decline");
  await press("Close");
  expect(discards()).toEqual([]);
});

it("names a folder that is not a loadable mod instead of a hash", async () => {
  state.install.mockResolvedValueOnce(
    answer({ status: "replace", name: SLUG, sha256: SHA, existingSha256: "" }),
  );
  await open();
  expect(document.body.textContent).toContain("Not a mod that can be loaded");
  await press("Replace and review");
  expect(state.install).toHaveBeenLastCalledWith({
    environmentId: MACHINE,
    input: { slug: SLUG, sha256: SHA, replace: "" },
  });
});

it("asks again when the folder changed before the replacement", async () => {
  const newer = "c".repeat(64);
  state.install.mockResolvedValueOnce(
    answer({ status: "replace", name: SLUG, sha256: SHA, existingSha256: MINE }),
  );
  state.install.mockResolvedValueOnce(
    answer({ status: "replace", name: SLUG, sha256: SHA, existingSha256: newer }),
  );
  await open();
  await press("Replace and review");
  expect(card()).toBeNull();
  expect(document.body.textContent).toContain(newer);
  expect(document.body.textContent).not.toContain(MINE);
  expect(onClose).not.toHaveBeenCalled();
});

it("says a refusal in the machine's words, closes and shows no card", async () => {
  const message = "Too many install links at once. Nothing was downloaded. Try again in a minute.";
  state.install.mockResolvedValueOnce(answer({ status: "refused", message }));
  await open();
  expect(state.toast).toHaveBeenCalledTimes(1);
  expect(state.toast).toHaveBeenCalledWith({
    type: "error",
    title: "The mod was not installed",
    description: message,
  });
  expect(card()).toBeNull();
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(state.navigate).not.toHaveBeenCalled();
  expect(discards()).toEqual([]);
});

it("says why when the machine could not be asked at all", async () => {
  state.install.mockResolvedValueOnce(
    AsyncResult.failure(
      Cause.fail(new Error("Only a person using Persi on this machine can install a mod.")),
    ),
  );
  await open();
  expect(state.toast).toHaveBeenCalledWith({
    type: "error",
    title: "The mod was not installed",
    description: "Only a person using Persi on this machine can install a mod.",
  });
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("sends a built-in starter to its place in Settings and an approved mod nowhere", async () => {
  state.install.mockResolvedValueOnce(
    answer({ status: "starter", name: "quota-gauge", hidden: false }),
  );
  await open();
  expect(state.navigate).toHaveBeenCalledWith({ to: "/settings/mods", hash: "mod-quota-gauge" });
  expect(state.toast).toHaveBeenCalledWith(expect.objectContaining({ type: "info" }));
  expect(onClose).toHaveBeenCalledTimes(1);

  await act(async () => root.render(null));
  state.navigate.mockReset();
  state.toast.mockReset();
  state.install.mockResolvedValueOnce(
    answer({ status: "approved", name: SLUG, sha256: SHA, saved: false }),
  );
  await open();
  expect(state.toast).toHaveBeenCalledWith(
    expect.objectContaining({ type: "info", title: `${SLUG} is already approved` }),
  );
  expect(state.navigate).not.toHaveBeenCalled();
  expect(discards()).toEqual([]);
});

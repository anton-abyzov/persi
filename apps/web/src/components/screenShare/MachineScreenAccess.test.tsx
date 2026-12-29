// @vitest-environment jsdom
import { EnvironmentId, type ScreenShareAccessDevice } from "@specweave-studio/contracts";
import { deviceLongIdOfThumbprint } from "@specweave-studio/shared/deviceShortId";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { ScreenAccessAnswer, TakeBackAnswer } from "./screenAccess.logic";

const ID = EnvironmentId.make("env-studio-host");
const LAPTOP: ScreenShareAccessDevice = {
  thumbprint: "bGFwdG9wLXRodW1icHJpbnQtZm9yLXRoaXMtdGVzdA",
  label: "Laptop",
  shortId: "AAAA",
  grants: { view: true, control: true, unlock: true, login: false },
};
const PHONE: ScreenShareAccessDevice = {
  thumbprint: "cGhvbmUtdGh1bWJwcmludC1mb3ItdGhpcy10ZXN0cw",
  label: "Phone",
  shortId: "BBBB",
  grants: { view: true, control: false, unlock: false, login: false },
};

const read = vi.fn<(id: EnvironmentId) => Promise<ScreenAccessAnswer>>();
const takeBack = vi.fn<(id: EnvironmentId, thumbprint: string) => Promise<TakeBackAnswer>>();
const toast = vi.fn();
vi.mock("./screenShareBrowser", () => ({
  readScreenAccess: (id: EnvironmentId) => read(id),
  takeScreenAccessBack: (id: EnvironmentId, thumbprint: string) => takeBack(id, thumbprint),
}));
vi.mock("../devices/ownDeviceId", () => ({
  useOwnDeviceLongId: () => deviceLongIdOfThumbprint(LAPTOP.thumbprint) ?? null,
}));
vi.mock("../ui/toast", () => ({ toastManager: { add: (words: unknown) => toast(words) } }));
const { MachineScreenAccess } = await import("./MachineScreenAccess");

let root: Root;
let host: HTMLElement;
const rows = () => [...host.querySelectorAll<HTMLElement>("[data-screen-access-device]")];
const row = (label: string) => rows().find((each) => each.textContent?.includes(label))!;
const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
const press = (button: HTMLElement) => act(async () => button.click());
/** Opens the list, as a person does. */
const open = async () => {
  await act(async () => root.render(<MachineScreenAccess environmentId={ID} machine="Studio" />));
  await act(async () => {
    const details = host.querySelector("details")!;
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
};
const askToTakeBack = (label: string) =>
  press(row(label).querySelector<HTMLElement>("[data-screen-access-take-back]")!);
const confirm = () => press(dialog()!.querySelector<HTMLElement>("[data-screen-access-confirm]")!);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  read.mockReset().mockResolvedValue({ state: "listed", devices: [LAPTOP, PHONE] });
  takeBack.mockReset().mockResolvedValue({ state: "taken_back" });
  toast.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("lists each device with what it may do, and marks the one in use", async () => {
  await open();
  expect(read).toHaveBeenCalledWith(ID);
  expect(rows()).toHaveLength(2);
  expect(row("Laptop").textContent).toContain("View, Control, Unlock");
  expect(row("Laptop").textContent).toContain("This device");
  expect(row("Phone").textContent).toContain("View");
  expect(row("Phone").textContent).not.toContain("Control");
  expect(row("Phone").textContent).not.toContain("This device");
});

it("takes back one device's access only after a confirmation, then reads the list again", async () => {
  await open();
  await askToTakeBack("Phone");
  expect(dialog()?.textContent).toContain("Take back the access of Phone?");
  expect(dialog()?.textContent).toContain("Only a person at Studio can allow it again.");
  expect(takeBack).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(1);

  read.mockResolvedValue({ state: "listed", devices: [LAPTOP] });
  await confirm();
  expect(takeBack.mock.calls).toEqual([[ID, PHONE.thumbprint]]);
  expect(read).toHaveBeenCalledTimes(2);
  expect(rows()).toHaveLength(1);
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({ type: "success", title: "Access taken back" }),
  );
});

it("sends nothing when the confirmation is cancelled", async () => {
  await open();
  await askToTakeBack("Phone");
  const cancel = [...dialog()!.querySelectorAll("button")].find(
    (button) => button.textContent === "Cancel",
  )!;
  await press(cancel);
  expect(takeBack).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(1);
  expect(toast).not.toHaveBeenCalled();
  expect(rows()).toHaveLength(2);
});

it("warns that it is the device in use before its own access goes", async () => {
  await open();
  await askToTakeBack("Laptop");
  expect(dialog()?.textContent).toContain("This is the device you are using.");
});

it("keeps the device listed and claims nothing when the machine did not answer", async () => {
  takeBack.mockRejectedValue(new Error("connection lost"));
  await open();
  await askToTakeBack("Phone");
  await confirm();
  expect(rows()).toHaveLength(2);
  expect(toast.mock.calls).toEqual([
    [expect.objectContaining({ type: "error", title: "Not confirmed" })],
  ]);
});

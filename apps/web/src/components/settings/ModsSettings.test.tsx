import type { ModEntry } from "@specweave-studio/contracts";
import { act, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const STARTER_MOD: ModEntry = {
  name: "new-year",
  version: "1.0.0",
  description: "Winter scene with countdown",
  status: "pending",
  starter: true,
  sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  permissions: [],
  problems: [],
};

const LOCAL_MOD: ModEntry = {
  name: "custom-panel",
  version: "0.2.0",
  description: "Local custom panel",
  status: "pending",
  starter: false,
  sha256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  permissions: ["threads:read"],
  problems: [],
};

const runtime = vi.hoisted(() => ({
  modsDir: "/Users/example/.specwithcode/m4/userdata/mods",
  mods: [] as ModEntry[],
  approveMod: vi.fn(async () => ({ _tag: "Success" as const, value: undefined })),
  disableMod: vi.fn(async () => ({ _tag: "Success" as const, value: undefined })),
  refresh: vi.fn(),
  dialogProps: {
    open: false as boolean,
    onOpenChange: undefined as ((open: boolean) => void) | undefined,
    onOpenChangeComplete: undefined as ((open: boolean) => void) | undefined,
  },
}));

vi.mock("../../i18n", () => ({
  useTx: () => (text: string) => text,
  useLocale: () => "en-US",
}));
vi.mock("../../mods/ModsHost", () => ({
  useModsList: () => ({
    data: { modsDir: runtime.modsDir, mods: runtime.mods },
    error: null,
    isPending: false,
    refresh: runtime.refresh,
  }),
  useModsSupport: () => ({ support: "supported", serverVersion: "1.3.44" }),
}));
vi.mock("../../mods/modsStore", () => ({
  useModsStore: () => undefined,
}));
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironmentId: () => "env-1",
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
  useEnvironmentCardAnswerPresence: () => "person",
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    approveMod: "approveMod",
    disableMod: "disableMod",
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (cmd: string) => (cmd === "approveMod" ? runtime.approveMod : runtime.disableMod),
}));
vi.mock("../ui/toast", () => ({
  toastManager: { add: vi.fn() },
}));
vi.mock("./StarterMods", () => ({
  StarterMod: ({ mod, onReview }: { mod: ModEntry; onReview: () => void }) => (
    <div data-starter-card={mod.name}>
      <button type="button" data-review-button={mod.name} onClick={onReview}>
        Review
      </button>
    </div>
  ),
  ModTemplate: () => <div data-mod-template="" />,
}));
vi.mock("./settingsLayout", () => ({
  SettingsPageContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SettingsSection: ({ children }: { children: ReactNode }) => <section>{children}</section>,
}));
vi.mock("../ui/alert-dialog", () => ({
  AlertDialog: ({
    open,
    onOpenChange,
    onOpenChangeComplete,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    onOpenChangeComplete?: (open: boolean) => void;
    children?: ReactNode;
  }) => {
    runtime.dialogProps = {
      open: Boolean(open),
      onOpenChange,
      onOpenChangeComplete,
    };
    return (
      <div data-alert-dialog="" data-open={String(Boolean(open))}>
        {children}
      </div>
    );
  },
  AlertDialogPopup: ({ children }: { children?: ReactNode }) => (
    <div data-alert-dialog-popup="">{children}</div>
  ),
  AlertDialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  AlertDialogTitle: ({ children }: { children?: ReactNode }) => (
    <h2 data-dialog-title="">{children}</h2>
  ),
  AlertDialogDescription: ({ children }: { children?: ReactNode }) => (
    <p data-dialog-description="">{children}</p>
  ),
  AlertDialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  AlertDialogClose: ({ children }: { children?: ReactNode }) => (
    <button type="button" data-dialog-close="">
      {children}
    </button>
  ),
}));

import { ModsSettingsPanel } from "./ModsSettings";

let renderer: ReactTestRenderer | null = null;

function textOf(node: ReactTestInstance): string {
  return node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");
}

function popupText(): string {
  const popup = renderer!.root.find((node) => node.props["data-alert-dialog-popup"] !== undefined);
  return textOf(popup);
}

function clickButton(predicate: (node: ReactTestInstance) => boolean) {
  const button = renderer!.root.find((node) => node.type === "button" && predicate(node));
  act(() => {
    button.props.onClick();
  });
}

function renderPanel() {
  act(() => {
    renderer = create(<ModsSettingsPanel />);
  });
}

beforeEach(() => {
  runtime.mods = [STARTER_MOD, LOCAL_MOD];
  runtime.approveMod.mockClear();
  runtime.disableMod.mockClear();
  runtime.refresh.mockClear();
  runtime.dialogProps = {
    open: false,
    onOpenChange: undefined,
    onOpenChangeComplete: undefined,
  };
});

afterEach(() => {
  if (renderer) act(() => renderer!.unmount());
  renderer = null;
});

describe("ModsSettingsPanel review dialog close transition", () => {
  it("keeps starter mod copy intact while closing after Approve and never flashes modsDir", async () => {
    renderPanel();

    // Closed initially: popup renders nothing and does not leak modsDir.
    expect(runtime.dialogProps.open).toBe(false);
    expect(popupText()).toBe("");

    // Open review dialog for starter mod.
    clickButton((node) => node.props["data-review-button"] === STARTER_MOD.name);
    expect(runtime.dialogProps.open).toBe(true);
    expect(popupText()).toContain("Approve new-year?");
    expect(popupText()).toContain("This starter comes with Persi.");
    expect(popupText()).toContain(STARTER_MOD.sha256);
    expect(popupText()).not.toContain(runtime.modsDir);

    // Click Approve: dialog transitions to open=false while staying mounted for exit animation.
    clickButton((node) => textOf(node) === "Approve");
    await act(async () => {
      await Promise.resolve();
    });

    expect(runtime.dialogProps.open).toBe(false);
    expect(runtime.approveMod).toHaveBeenCalledTimes(1);
    expect(runtime.approveMod).toHaveBeenCalledWith({
      environmentId: "env-1",
      input: { name: STARTER_MOD.name, sha256: STARTER_MOD.sha256 },
    });

    // While closing (before onOpenChangeComplete), starter content stays intact.
    const closingText = popupText();
    expect(closingText).toContain("Approve new-year?");
    expect(closingText).toContain("This starter comes with Persi.");
    expect(closingText).not.toContain("Approve ?");
    expect(closingText).not.toContain(runtime.modsDir);

    // Clicking Approve again during exit fade-out does not double-submit.
    clickButton((node) => textOf(node) === "Approve");
    expect(runtime.approveMod).toHaveBeenCalledTimes(1);

    // Once Base UI finishes exit animation, onOpenChangeComplete(false) clears the popup.
    act(() => {
      runtime.dialogProps.onOpenChangeComplete?.(false);
    });
    expect(popupText()).toBe("");
  });

  it("keeps local mod copy intact while closing on Cancel and preserves reopen during close", () => {
    renderPanel();

    // Open review dialog for local mod.
    clickButton((node) => textOf(node) === "Review and approve");
    expect(runtime.dialogProps.open).toBe(true);
    expect(popupText()).toContain("Approve custom-panel?");
    expect(popupText()).toContain(`${runtime.modsDir}/custom-panel`);
    expect(popupText()).toContain(
      "See session titles, project names and status on this host (never messages)",
    );

    // Dismiss dialog via onOpenChange(false) (Cancel / Escape / backdrop).
    act(() => {
      runtime.dialogProps.onOpenChange?.(false);
    });
    expect(runtime.dialogProps.open).toBe(false);
    expect(popupText()).toContain("Approve custom-panel?");
    expect(popupText()).toContain(`${runtime.modsDir}/custom-panel`);
    expect(popupText()).not.toContain("Approve ?");
    expect(popupText()).not.toContain(`${runtime.modsDir}/ `);

    // Reopen for starter mod before the previous close finishes.
    clickButton((node) => node.props["data-review-button"] === STARTER_MOD.name);
    expect(runtime.dialogProps.open).toBe(true);
    expect(popupText()).toContain("Approve new-year?");

    // A stale onOpenChangeComplete(false) must not clear the newly opened starter dialog.
    act(() => {
      runtime.dialogProps.onOpenChangeComplete?.(false);
    });
    expect(runtime.dialogProps.open).toBe(true);
    expect(popupText()).toContain("Approve new-year?");
    expect(popupText()).not.toContain(runtime.modsDir);
  });
});

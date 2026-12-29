import { act, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { PhoneSetupDialog } from "./PhoneSetupDialog";

const { passthrough } = vi.hoisted(() => ({
  passthrough: ({ children }: { children?: unknown }) => children as ReactNode,
}));
vi.mock("../ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
    open ? <div>{children}</div> : null,
  DialogDescription: passthrough,
  DialogFooter: passthrough,
  DialogHeader: passthrough,
  DialogPanel: passthrough,
  DialogPopup: passthrough,
  DialogTitle: passthrough,
}));
vi.mock("../ui/qr-code", () => ({ QRCodeSvg: () => null }));
vi.mock("../ui/button", () => ({
  Button: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
    <button onClick={onClick}>{children}</button>
  ),
  InlineButton: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
    <button onClick={onClick}>{children}</button>
  ),
}));

const tailnetAddress = {
  httpBaseUrl: "https://mac.tailnet-example.ts.net/",
  hint: "tailnet",
} as never;

let renderer: ReactTestRenderer | null = null;
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = null;
});

type Props = Parameters<typeof PhoneSetupDialog>[0];

function render(props: Partial<Props> = {}) {
  act(() => {
    renderer = create(
      <PhoneSetupDialog
        open
        onOpenChange={() => {}}
        address={tailnetAddress}
        code={null}
        canPair
        isCreating={false}
        error={null}
        hasAccessControls
        onShowAccessSettings={() => {}}
        onGenerate={() => {}}
        onCopyAddress={() => {}}
        onCopyCode={() => {}}
        {...props}
      />,
    );
  });
  return renderer!;
}

const text = (r: ReactTestRenderer) => JSON.stringify(r.toJSON());
const buttons = (r: ReactTestRenderer) =>
  r.root.findAllByType("button").map((node) => String(node.props.children));
const button = (r: ReactTestRenderer, label: string) =>
  r.root.find((node) => node.type === "button" && node.props.children === label);

it("names what to turn on and offers the button that does it", () => {
  const onTurnOnNetworkAccess = vi.fn();
  const onShowAccessSettings = vi.fn();
  const r = render({ address: null, onTurnOnNetworkAccess, onShowAccessSettings });
  expect(text(r)).toContain("Network access, for a phone on the same Wi-Fi or network.");
  expect(text(r)).toContain("Tailscale HTTPS, for a phone on your Tailscale network, anywhere.");
  expect(buttons(r)).toEqual(["Set up Tailscale HTTPS", "Turn on Network access"]);
  act(() => button(r, "Turn on Network access").props.onClick());
  expect(onTurnOnNetworkAccess).toHaveBeenCalledTimes(1);
  expect(onShowAccessSettings).not.toHaveBeenCalled();
  act(() => button(r, "Set up Tailscale HTTPS").props.onClick());
  expect(onShowAccessSettings).toHaveBeenCalledTimes(1);
  expect(onTurnOnNetworkAccess).toHaveBeenCalledTimes(1);
});

it("says where to go in a window that has no such switches", () => {
  const r = render({ address: null, hasAccessControls: false });
  expect(text(r)).toContain("This window cannot change how this computer is reached.");
  expect(text(r)).toContain("Open Persi on this computer");
  expect(buttons(r)).toEqual([]);
});

it("cannot make a code in a window without leave to", () => {
  const r = render({ canPair: false });
  expect(text(r)).toContain("This window cannot make a QR code.");
  expect(buttons(r)).toEqual([]);
});

it("names the phone's own buttons and offers the link beside a ready code", () => {
  const r = render({
    code: { status: "ready", url: "https://x/pair#token=A", expiresAt: "10:46" },
  });
  for (const label of ["Connect your computers", "Scan QR code", "Add another computer"])
    expect(text(r)).toContain(`“${label}”`);
  expect(text(r)).toContain("Works once, until 10:46");
  expect(buttons(r)).toEqual(["Copy computer address", "Copy connection link"]);
});

it("offers a new code when the old one expired or the address changed", () => {
  const onGenerate = vi.fn();
  for (const status of ["expired", "route-changed"] as const) {
    const r = render({ code: { status }, onGenerate });
    expect(buttons(r)).not.toContain("Copy connection link");
    act(() => button(r, "Show a new QR code").props.onClick());
    act(() => r.unmount());
  }
  expect(onGenerate).toHaveBeenCalledTimes(2);
});

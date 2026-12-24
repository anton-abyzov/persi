import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import {
  ActivityIcon,
  ChartNoAxesColumnIcon,
  ChevronsUpDownIcon,
  LogInIcon,
  LogOutIcon,
  MonitorSmartphoneIcon,
  NetworkIcon,
  SettingsIcon,
  UserRoundCogIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { isElectron } from "../../env";
import { useTx } from "../../i18n";
import { shortcutLabelForCommand } from "../../keybindings";
import { cn } from "../../lib/utils";
import { usePrimaryEnvironment, usePullRequestsSupported } from "../../state/environments";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { FeatureSlot, lazyFeature } from "../LazyFeature";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuShortcut,
  MenuTrigger,
} from "../ui/menu";
import { SidebarMenuButton, SidebarMenuItem, useSidebar } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { type AccountMark, accountMenuPresentation, type ConnectAccount } from "./accountMenuModel";
import {
  AccountAvatar,
  accountLabel,
  type AccountMenuSwitcher,
  AccountSwitcherRows,
  AccountSwitcherSignOutRows,
  nextAccount,
  otherAccountsUnread,
  switcherMarks,
} from "./AccountSwitcherMenu";

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

export interface ConnectAccountActions {
  readonly account: ConnectAccount;
  readonly onSignIn: () => void;
  /** Null until the Clerk account page can open. */
  readonly onManage: (() => void) | null;
  readonly onSignOut: () => void;
}

export type AccountMenuDestination = "/settings" | "/usage" | "/status" | "/settings/connections";

/** The button and its menu, with everything it shows passed in. */
export function AccountMenuView({
  compact,
  machine,
  connect,
  usageShortcut,
  machinesShortcut = null,
  pullRequestsSupported,
  onNavigate,
  onOpenPullRequests,
  onAddDevice,
  switcher = null,
}: {
  readonly compact: boolean;
  readonly machine: string;
  readonly connect: ConnectAccountActions | null;
  readonly usageShortcut: string | null;
  /** The `machines.open` shortcut label, shown beside "Machines and connections". */
  readonly machinesShortcut?: string | null;
  readonly pullRequestsSupported: boolean;
  readonly onNavigate: (to: AccountMenuDestination) => void;
  readonly onOpenPullRequests: () => void;
  /** Opens the add dialog: a phone or a computer, each with its code. */
  readonly onAddDevice: () => void;
  /** The Persi accounts on this computer or in this browser (2005); null without them. */
  readonly switcher?: AccountMenuSwitcher | null;
}) {
  const tx = useTx();
  const { name, header, signIn, tone, avatarName } = accountMenuPresentation(
    connect?.account ?? { status: "unavailable" },
    machine,
  );
  const signedIn = connect?.account.status === "signedIn";
  const imageUrl =
    connect?.account.status === "signedIn" ? (connect.account.imageUrl ?? null) : null;
  // With two accounts or more, one click on the small avatar opens the next one.
  const next = switcher === null || compact ? null : nextAccount(switcher.state);
  // With one account everything below is empty, so its button looks as it always did.
  const marks: ReadonlyMap<string, AccountMark> =
    switcher === null ? new Map() : switcherMarks(switcher.state);
  const current = switcher?.state.accounts.find((account) => account.current) ?? null;
  const pending = switcher?.pending ?? null;
  const pendingName =
    pending === null
      ? null
      : pending.accountId === null
        ? tx("Adding an account…")
        : tx("Opening {name}…", { name: pending.name ?? tx("Persi account") });
  const unread = switcher === null ? 0 : otherAccountsUnread(switcher.state);
  const nextUnread = next?.current === false ? Math.max(0, next.unread ?? 0) : 0;
  // The quick-switch avatar wears its own account's dot; this one is for the rest.
  const elsewhereUnread = unread - nextUnread;
  const avatar =
    compact && pending !== null ? (
      <span className="flex size-6 shrink-0 items-center justify-center">
        <Spinner size="sm" tone="muted" />
      </span>
    ) : (
      <AccountAvatar
        name={avatarName ?? name}
        imageUrl={imageUrl}
        mark={current === null ? undefined : marks.get(current.id)}
        dot={elsewhereUnread > 0}
      />
    );
  const buttonLabel = [
    `Account: ${pendingName ?? name}`,
    ...(unread > 0 ? [tx("{count} unread in other accounts", { count: unread })] : []),
  ].join(", ");
  const nextShortcut =
    next === null || switcher === null
      ? null
      : (switcher.shortcuts[switcher.state.accounts.indexOf(next)] ?? null);
  const nextTitle =
    next === null
      ? ""
      : [
          tx("Switch to {name}", { name: accountLabel(next) }),
          ...(nextUnread > 0 ? [tx("{count} unread", { count: nextUnread })] : []),
        ].join(" · ");

  // The menu stays open on an account while it opens, and closes once that is over.
  const [menuOpen, setMenuOpen] = useState(false);
  const wasPending = useRef(false);
  useEffect(() => {
    if (wasPending.current && pending === null) setMenuOpen(false);
    wasPending.current = pending !== null;
  }, [pending]);

  const trigger = compact ? (
    <MenuTrigger
      render={
        <SidebarMenuButton
          aria-label={buttonLabel}
          aria-busy={pending === null ? undefined : "true"}
          size="icon"
        >
          {avatar}
        </SidebarMenuButton>
      }
    />
  ) : (
    <MenuTrigger
      render={
        <SidebarMenuButton
          aria-label={buttonLabel}
          aria-busy={pending === null ? undefined : "true"}
        >
          {avatar}
          <span
            className={cn(
              "min-w-0 flex-1 truncate",
              pendingName !== null
                ? "text-muted-foreground"
                : tone === "warning"
                  ? "font-medium text-warning-foreground"
                  : "text-sidebar-foreground",
            )}
            data-account-button-name
          >
            {pendingName ?? name}
          </span>
          {next !== null ? <span aria-hidden="true" className="w-6 shrink-0" /> : null}
          {pendingName !== null ? (
            <Spinner size="sm" tone="muted" className="ms-auto" />
          ) : (
            <ChevronsUpDownIcon className="ms-auto size-3.5! opacity-70" />
          )}
        </SidebarMenuButton>
      }
    />
  );

  return (
    <SidebarMenuItem className={cn(compact ? "shrink-0" : "min-w-0 flex-1")}>
      <Menu open={menuOpen} onOpenChange={setMenuOpen}>
        {compact ? (
          <Tooltip>
            <TooltipTrigger render={trigger} />
            <TooltipPopup side="top">Account and settings</TooltipPopup>
          </Tooltip>
        ) : (
          trigger
        )}
        <MenuPopup align="start" className="min-w-64" side="top" sideOffset={6}>
          {switcher !== null ? <AccountSwitcherRows switcher={switcher} /> : null}
          <MenuGroup>
            <MenuGroupLabel title={header}>
              <span className="block truncate">{header}</span>
            </MenuGroupLabel>
            {signIn && connect ? (
              <MenuItem onClick={connect.onSignIn} title={signIn.hint}>
                <LogInIcon />
                {signIn.label}
              </MenuItem>
            ) : null}
            <MenuItem onClick={() => onNavigate("/settings")}>
              <SettingsIcon />
              Settings
              {isElectron && IS_MAC ? <MenuShortcut>⌘,</MenuShortcut> : null}
            </MenuItem>
            <MenuItem onClick={() => onNavigate("/usage")}>
              <ChartNoAxesColumnIcon />
              Usage
              {usageShortcut ? <MenuShortcut>{usageShortcut}</MenuShortcut> : null}
            </MenuItem>
            <MenuItem onClick={() => onNavigate("/status")}>
              <ActivityIcon />
              Status
            </MenuItem>
            {pullRequestsSupported ? (
              <MenuItem onClick={onOpenPullRequests}>
                <PullRequestGlyph.pullRequest />
                Code Review
              </MenuItem>
            ) : null}
          </MenuGroup>
          <MenuSeparator />
          <MenuGroup>
            <MenuItem onClick={onAddDevice}>
              <MonitorSmartphoneIcon />
              Add a device or machine
            </MenuItem>
            <MenuItem onClick={() => onNavigate("/settings/connections")}>
              <NetworkIcon />
              Machines and connections
              {machinesShortcut ? <MenuShortcut>{machinesShortcut}</MenuShortcut> : null}
            </MenuItem>
          </MenuGroup>
          {signedIn && connect ? (
            <>
              <MenuSeparator />
              <MenuGroup>
                {connect.onManage ? (
                  <MenuItem onClick={connect.onManage}>
                    <UserRoundCogIcon />
                    Manage account
                  </MenuItem>
                ) : null}
                <MenuItem onClick={connect.onSignOut}>
                  <LogOutIcon />
                  {/* With several accounts, say which one goes. */}
                  {current !== null && switcher !== null && switcher.state.accounts.length > 1
                    ? tx("Sign out of {name}", { name: accountLabel(current) })
                    : "Sign out"}
                </MenuItem>
                {switcher !== null ? <AccountSwitcherSignOutRows switcher={switcher} /> : null}
              </MenuGroup>
            </>
          ) : switcher !== null && switcher.state.accounts.length > 1 ? (
            // Signed out here, the list still needs its way to make room and to sign out the rest.
            <>
              <MenuSeparator />
              <MenuGroup>
                <AccountSwitcherSignOutRows switcher={switcher} />
              </MenuGroup>
            </>
          ) : null}
        </MenuPopup>
      </Menu>
      {next !== null && switcher !== null ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                data-account-quick-switch={next.id}
                aria-label={nextTitle}
                aria-disabled={pending === null ? undefined : "true"}
                className="absolute inset-y-0 end-7 my-auto flex size-6 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring aria-disabled:cursor-default"
                onClick={() => (pending === null ? switcher.onSwitch(next.id) : undefined)}
              >
                {/* The button's own spinner says a switch is on its way; this one waits. */}
                <AccountAvatar
                  name={accountLabel(next)}
                  imageUrl={next.imageUrl}
                  mark={marks.get(next.id)}
                  dot={nextUnread > 0}
                  className={cn(
                    "size-5",
                    pending !== null
                      ? "opacity-50"
                      : nextUnread > 0
                        ? null
                        : "opacity-80 hover:opacity-100",
                  )}
                />
              </button>
            }
          />
          <TooltipPopup side="top">
            {nextTitle}
            {nextShortcut === null ? null : (
              <span className="ms-2 text-muted-foreground">{nextShortcut}</span>
            )}
          </TooltipPopup>
        </Tooltip>
      ) : null}
    </SidebarMenuItem>
  );
}

// The add dialog (pairing codes, machine setup) loads when it is first asked for.
const AddDeviceDialog = lazyFeature(() =>
  import("../settings/AddDeviceDialog").then((module) => module.AddDeviceDialog),
);

/**
 * One account button in place of the footer's row of icons, like Claude's:
 * Settings, Usage and Pull Requests live in its menu, along with the add
 * dialog for a phone or a computer and the way to Settings > Machines. On Settings, Usage or
 * Pull Requests it shrinks to its avatar beside the Back button. `connect` is
 * null in builds without Persi Connect.
 */
export function AccountMenu({
  compact,
  connect,
  switcher = null,
}: {
  readonly compact: boolean;
  readonly connect: ConnectAccountActions | null;
  readonly switcher?: AccountMenuSwitcher | null;
}) {
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const pullRequestsSupported = usePullRequestsSupported();
  const primary = usePrimaryEnvironment();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);

  const go = useCallback(
    (to: AccountMenuDestination) => {
      if (isMobile) setOpenMobile(false);
      void navigate({ to });
    },
    [isMobile, navigate, setOpenMobile],
  );
  const openPullRequests = useCallback(() => {
    if (isMobile) setOpenMobile(false);
    void navigate({ to: "/pull-requests", search: readPullRequestListPreferences() });
  }, [isMobile, navigate, setOpenMobile]);

  // Adding opens a dialog over the current screen; Settings > Machines is the list.
  const [adding, setAdding] = useState(false);
  // The dialog mounts on its first open and stays, so closing it still animates.
  const [addMounted, setAddMounted] = useState(false);
  const addDeviceOrMachine = useCallback(() => {
    if (isMobile) setOpenMobile(false);
    setAddMounted(true);
    setAdding(true);
  }, [isMobile, setOpenMobile]);
  const showFallback = useCallback(
    (target: string) => void navigate({ to: "/settings/machines", hash: target }),
    [navigate],
  );

  return (
    <>
      <AccountMenuView
        compact={compact}
        machine={primary?.label ?? "This machine"}
        connect={connect}
        usageShortcut={shortcutLabelForCommand(keybindings, "usage.open")}
        machinesShortcut={shortcutLabelForCommand(keybindings, "machines.open")}
        pullRequestsSupported={pullRequestsSupported}
        onNavigate={go}
        onOpenPullRequests={openPullRequests}
        onAddDevice={addDeviceOrMachine}
        switcher={switcher}
      />
      {addMounted ? (
        <FeatureSlot
          feature={AddDeviceDialog}
          placement="overlay"
          onDismiss={() => setAdding(false)}
        >
          <AddDeviceDialog
            environmentId={primary?.environmentId ?? null}
            open={adding}
            onOpenChange={setAdding}
            onShowFallback={showFallback}
          />
        </FeatureSlot>
      ) : null}
    </>
  );
}

import { useTx } from "../../i18n";
import {
  AuthStandardClientScopes,
  type AdvertisedEndpoint,
  type AuthEnvironmentScope,
  type AuthPairingCredentialResult,
  type ServerDirectEndpoint,
} from "@specweave-studio/contracts";
import * as DateTime from "effect/DateTime";
import { SmartphoneIcon } from "lucide-react";
import {
  memo,
  useCallback,
  useMemo,
  useState,
  useEffect,
  useRef,
  useSyncExternalStore,
} from "react";

import {
  createServerPairingCredential,
  readPrimaryEnvironmentTarget,
} from "~/environments/primary";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  buildPhonePairingUrl,
  phonePairingCodeState,
  type PhonePairingAddress,
  resolvePhonePairingAddress,
} from "./PairPhone.logic";
import {
  readPhoneCodeRequest,
  subscribePhoneCodeRequest,
  takePhoneCodeRequest,
} from "./phoneCodeRequest";
import { PhoneSetupDialog, type PhoneSetupCode } from "./PhoneSetupDialog";
import type { TeamRulesLock } from "../../teamRules/teamRulesView";
import {
  SettingsRow,
  SettingsSearchTarget,
  SettingsSection,
  TeamRulesLabel,
} from "./settingsLayout";
import { TeamRulesInert } from "./TeamRulesLock";
import { searchableSetting, type SettingsSearchItemId } from "./settingsSearch";

const PHONE_LINK_LABEL = "Phone";
const PAIR_PHONE_SETTING: SettingsSearchItemId = "pair-phone";

/** The server this window talks to, which is not always the page's own origin. */
function currentServerOrigin(): string | null {
  try {
    return readPrimaryEnvironmentTarget()?.target.httpBaseUrl ?? window.location.origin;
  } catch {
    return null;
  }
}

function formatClockTime(value: DateTime.Utc): string {
  return new Date(DateTime.toEpochMillis(value)).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
}

type PairPhoneSettingsProps = {
  /** The endpoint Settings uses for connection links on this machine. */
  readonly endpoint: AdvertisedEndpoint | null;
  /** Addresses the server reports for itself, for windows without the desktop bridge. */
  readonly serverEndpoints: ReadonlyArray<ServerDirectEndpoint> | undefined;
  readonly canCreateLinks: boolean;
  /** Scopes this window holds; the phone link never asks for more. */
  readonly delegatableScopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly onPairingLinkCreated: (result: AuthPairingCredentialResult) => void;
  /** Whether this window shows the Network access and Tailscale HTTPS rows (desktop app). */
  readonly hasAccessControls: boolean;
  /** Scrolls to the section with Network access and Tailscale HTTPS. */
  readonly onShowAccessSettings: () => void;
  /** Turns Network access on, where this window can. The dialog offers it as a button. */
  readonly onTurnOnNetworkAccess?: (() => void) | undefined;
  /**
   * Connect is the way to add a phone here, so this is one quiet row,
   * "No account? Connect with a QR code.", never a primary button.
   */
  readonly folded?: boolean;
  /** Set when this machine's rules refuse new phones. */
  readonly teamRulesLock?: TeamRulesLock | null;
  /**
   * This window has read its access, the rules and this computer's addresses. Until then a
   * "Show QR code" press made elsewhere waits, so "no address" is never guessed.
   */
  readonly loaded?: boolean;
};

/**
 * Connecting a phone with a QR code, for a person without an account: the phone
 * dials this computer itself. The press that opens the dialog also makes the
 * one-time code, when this computer has an address a phone can reach.
 */
export const PairPhoneSettings = memo(function PairPhoneSettings({
  endpoint,
  serverEndpoints,
  canCreateLinks,
  delegatableScopes,
  onPairingLinkCreated,
  hasAccessControls,
  onShowAccessSettings,
  onTurnOnNetworkAccess,
  folded = false,
  teamRulesLock = null,
  loaded = true,
}: PairPhoneSettingsProps) {
  const tx = useTx();
  const address = useMemo(
    () =>
      resolvePhonePairingAddress({
        endpoint,
        serverEndpoints,
        currentOrigin: currentServerOrigin(),
      }),
    [endpoint, serverEndpoints],
  );
  const [open, setOpen] = useState(false);
  const [created, setCreated] = useState<{
    result: AuthPairingCredentialResult;
    address: PhonePairingAddress;
  } | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  const openNow = useRef(false);
  const creating = useRef(false);
  useEffect(() => {
    if (!open || created === null) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [open, created]);
  const codeState =
    created === null
      ? null
      : phonePairingCodeState({
          createdAddress: created.address,
          currentAddress: address,
          expiresAt: DateTime.toEpochMillis(created.result.expiresAt),
          now,
        });
  const code: PhoneSetupCode | null =
    created === null
      ? null
      : codeState === "ready"
        ? {
            status: "ready",
            url: buildPhonePairingUrl(created.address, created.result.credential),
            expiresAt: formatClockTime(created.result.expiresAt),
          }
        : { status: codeState! };
  const changeOpen = (next: boolean) => {
    openNow.current = next;
    setOpen(next);
    setCreated(null);
    setError(null);
    setNow(Date.now());
  };

  // Rules that arrive while the dialog is open close it for good: lifting them later must not
  // open it again without a press.
  const locked = teamRulesLock !== null;
  useEffect(() => {
    if (!locked) return;
    openNow.current = false;
    setOpen(false);
    setCreated(null);
    setError(null);
  }, [locked]);

  const phoneScopes = useMemo(
    () => AuthStandardClientScopes.filter((scope) => delegatableScopes.includes(scope)),
    [delegatableScopes],
  );
  const canPair = canCreateLinks && phoneScopes.length > 0;

  const handlePair = useCallback(async () => {
    if (!canPair || address === null || creating.current) return;
    creating.current = true;
    setIsCreating(true);
    setError(null);
    try {
      const result = await createServerPairingCredential({
        label: PHONE_LINK_LABEL,
        scopes: phoneScopes,
      });
      onPairingLinkCreated(result);
      // A code that arrives after the dialog closed is not shown when it opens again.
      if (openNow.current) {
        setNow(Date.now());
        setCreated({ result, address });
      }
    } catch (error) {
      if (openNow.current) {
        setError(error instanceof Error ? error.message : "Could not make a QR code. Try again.");
      }
    } finally {
      creating.current = false;
      setIsCreating(false);
    }
  }, [canPair, address, phoneScopes, onPairingLinkCreated]);

  // The press is what makes a code: turning an address on later only offers the button.
  const showCode = () => {
    changeOpen(true);
    void handlePair();
  };

  const request = useSyncExternalStore(
    subscribePhoneCodeRequest,
    readPhoneCodeRequest,
    readPhoneCodeRequest,
  );
  // Someone pressed "Show QR code" in the add dialog. Taking the request is one-shot, so this
  // answers that press exactly once, whether the row was here already or the press led to it.
  // No dependency list: it must use this render's address and access, not an earlier one's.
  useEffect(() => {
    if (request === null || !loaded || !takePhoneCodeRequest()) return;
    if (teamRulesLock === null) showCode();
  });

  const copy = async (value: string, title: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toastManager.add(stackedThreadToast({ type: "success", title }));
    } catch {
      setError("Could not copy. Scan the QR code instead.");
    }
  };

  const cannotPair = tx(
    "This window cannot make a QR code. Quit and reopen Persi so it signs in with full access to this computer.",
  );
  const description = !canPair
    ? cannotPair
    : address === null
      ? hasAccessControls
        ? tx(
            "To connect with a QR code, the phone needs an address for this computer. Turn on Network access or Tailscale HTTPS first.",
          )
        : tx(
            "To connect with a QR code, open these settings in the Persi desktop app on this computer and turn on Network access or Tailscale HTTPS.",
          )
      : tx("Scan a one-time QR code with Persi on the phone. It connects to {url}.", {
          url: address.httpBaseUrl.replace(/\/$/u, ""),
        });

  const content = (
    <>
      {folded ? (
        <div
          data-pair-phone-row
          className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2 sm:px-4"
        >
          <p className="min-w-0 flex-1 text-xs text-muted-foreground">
            {teamRulesLock?.message ??
              (canPair ? tx("No account? Connect with a QR code.") : cannotPair)}
          </p>
          {teamRulesLock ? <TeamRulesLabel>{teamRulesLock.setBy}</TeamRulesLabel> : null}
          <TeamRulesInert lock={teamRulesLock}>
            <Button size="xs" variant="outline" disabled={!canPair} onClick={showCode}>
              {tx("Show QR code")}
            </Button>
          </TeamRulesInert>
        </div>
      ) : (
        <SettingsRow
          title={tx("Connect a phone")}
          description={teamRulesLock?.message ?? description}
          status={
            teamRulesLock ? <TeamRulesLabel>{teamRulesLock.setBy}</TeamRulesLabel> : undefined
          }
          control={
            <TeamRulesInert lock={teamRulesLock}>
              <Button size="sm" variant="outline" disabled={!canPair} onClick={showCode}>
                {tx("Show QR code")}
              </Button>
            </TeamRulesInert>
          }
        />
      )}
      <PhoneSetupDialog
        open={open && teamRulesLock === null}
        onOpenChange={changeOpen}
        address={address}
        code={code}
        canPair={canPair}
        isCreating={isCreating}
        error={error}
        hasAccessControls={hasAccessControls}
        onShowAccessSettings={() => {
          changeOpen(false);
          onShowAccessSettings();
        }}
        onTurnOnNetworkAccess={onTurnOnNetworkAccess}
        onGenerate={() => void handlePair()}
        onCopyAddress={() => {
          if (address !== null) void copy(address.httpBaseUrl, "Computer address copied");
        }}
        onCopyCode={() => {
          if (
            created !== null &&
            canPair &&
            phonePairingCodeState({
              createdAddress: created.address,
              currentAddress: address,
              expiresAt: DateTime.toEpochMillis(created.result.expiresAt),
              now: Date.now(),
            }) === "ready"
          ) {
            void copy(
              buildPhonePairingUrl(created.address, created.result.credential),
              "Connection link copied",
            );
          }
        }}
      />
    </>
  );

  if (folded) {
    return (
      <SettingsSearchTarget id={searchableSetting(PAIR_PHONE_SETTING).id}>
        {content}
      </SettingsSearchTarget>
    );
  }

  return (
    <SettingsSection
      {...searchableSetting(PAIR_PHONE_SETTING)}
      title="Phone"
      icon={<SmartphoneIcon aria-hidden className="size-4" />}
    >
      {content}
    </SettingsSection>
  );
});

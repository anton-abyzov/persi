import {
  isTransportConnectionErrorMessage,
  isRpcTransportError,
} from "@specweave-studio/client-runtime/errors";
import { AuthSettingsWriteScope, SHARE_ACTIVE_LINK_MESSAGE } from "@specweave-studio/contracts";
import { useEnvironment } from "../../state/environments";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useAtomValue } from "@effect/atom-react";
import { connectAccountStateAtom } from "../../cloud/connectAccountState";
import { useEnvironmentSessionState, useEnvironmentScope } from "../../state/session";
import { usePrimaryCloudLinkState } from "../../cloud/primaryCloudLinkState";
import { createEnvironmentRpcCommand } from "@specweave-studio/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import {
  WS_METHODS,
  type EnvironmentId,
  type ShareGrantInput,
  type ShareBundleId,
} from "@specweave-studio/contracts";
import {
  createContext,
  useContext,
  useCallback,
  type ReactNode,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useTx, type TranslatePhrase } from "../../i18n";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogPanel,
  DialogFooter,
} from "../ui/dialog";
import { codeOf, unwrap } from "./sharingModel";
import { errors } from "./sharePreviewModel";
import { WebLinksSetting } from "./WebLinksSetting";

const grant = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "share:grant",
  tag: WS_METHODS.shareBundlesGrant,
});
export type LinkChannel = "private-link" | "public-link";
/** "person" is a private link that allows copies, for one recipient who keeps it in Persi. */
export type LinkMode = LinkChannel | "person";
/** The one thing that stops a link on this machine now. Each has its own sentence and action. */
export type LinkBlocker = "signed-out" | "no-access" | "offline" | "web-links-off" | "not-linked";
function blockerText(blocker: LinkBlocker, tx: TranslatePhrase) {
  return blocker === "signed-out"
    ? tx("Sign in to Connect to create links.")
    : blocker === "no-access"
      ? tx("Settings access on this machine is required to create links.")
      : blocker === "offline"
        ? tx("This machine is offline.")
        : blocker === "web-links-off"
          ? tx("Web links is off on this machine. Choose a link to turn it on.")
          : tx("This machine is not linked to Connect. Links are served through Connect.");
}
type Props = {
  environmentId: EnvironmentId;
  channel: LinkMode;
  title: string;
  enabled: boolean;
  blocker: LinkBlocker | null;
  prepare: () => Promise<{ bundleId: ShareBundleId; rootHash: string }>;
  onClose: () => void;
  onCreated: () => void;
  onStale?: ((code: "not_found" | "preview_mismatch") => void) | undefined;
};
type Origin = { environmentId: EnvironmentId; machine: string; relayManaged: boolean };
type Receipt = Origin & { title: string; url: string; passcode?: string; person?: boolean };
type GrantNotice = Receipt | (Origin & { warning: string });
const ReceiptContext = createContext<{
  enqueue: (receipt: GrantNotice) => void;
  hostedStatic: boolean;
} | null>(null);
// The one-time result must survive the machine panel or preview unmounting
// during reconnect. Keep it in memory only until close or loss of access.
export function LinkReceipts({
  children,
  hostedStatic = false,
}: {
  children: ReactNode;
  hostedStatic?: boolean;
}) {
  // A standalone Sharing panel owns its queue only outside the authenticated shell.
  const parent = useContext(ReceiptContext);
  return parent ? (
    <>{children}</>
  ) : (
    <ReceiptQueue hostedStatic={hostedStatic}>{children}</ReceiptQueue>
  );
}
function ReceiptQueue({ children, hostedStatic }: { children: ReactNode; hostedStatic: boolean }) {
  const [queue, setQueue] = useState<{ id: number; notice: GrantNotice }[]>([]);
  const next = useRef(0);
  const enqueue = useCallback((notice: GrantNotice) => {
    const item = { id: next.current++, notice };
    setQueue((q) => [...q, item]);
  }, []);
  const remove = useCallback((id: number) => {
    setQueue((q) => q.filter((item) => item.id !== id));
  }, []);
  const context = useMemo(() => ({ enqueue, hostedStatic }), [enqueue, hostedStatic]);
  return (
    <ReceiptContext.Provider value={context}>
      {children}
      {queue.map(({ id, notice }, index) => (
        <QueuedNotice
          key={id}
          id={id}
          result={notice}
          first={index === 0}
          hostedStatic={hostedStatic}
          remove={remove}
        />
      ))}
    </ReceiptContext.Provider>
  );
}

// Observe hidden notices too. A later sign-in must not bring an old receipt back.
function QueuedNotice({
  id,
  result,
  first,
  hostedStatic,
  remove,
}: {
  id: number;
  result: GrantNotice;
  first: boolean;
  hostedStatic: boolean;
  remove: (id: number) => void;
}) {
  const tx = useTx();
  const environment = useEnvironment(result.environmentId);
  const { isReady } = useEnvironmentPresentation(result.environmentId);
  const session = useEnvironmentSessionState(result.environmentId);
  const account = useAtomValue(connectAccountStateAtom);
  const ended =
    (isReady && !environment) ||
    environment?.connection.reapprovalRequired ||
    environment?.connection.connectSignInRequired ||
    (environment?.connection.phase === "connected" && session.data?.authenticated === false) ||
    (account === "signed-out" &&
      (hostedStatic || result.relayManaged || environment?.relayManaged));
  const blocked = environment?.connection.blockedReason === "authentication";
  useLayoutEffect(() => {
    if (ended) {
      remove(id);
      return;
    }
    // Bearer rotation can briefly block authentication. Only retain the notice
    // id in the timer, and let each queued notice recover independently.
    if (!blocked) return;
    const timer = window.setTimeout(remove, 10_000, id);
    return () => window.clearTimeout(timer);
  }, [blocked, ended, id, remove]);
  if (ended || !first || !environment) return null;
  const dismiss = () => remove(id);
  return "warning" in result ? (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v) dismiss();
      }}
    >
      <DialogPopup showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{tx("Sharing")}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <bdi>{result.machine}</bdi>
          <p role="alert">{result.warning}</p>
        </DialogPanel>
        <DialogFooter>
          <Button onClick={dismiss}>{tx("Close")}</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  ) : (
    <CopyReceipt result={result} onClose={dismiss} />
  );
}
function CopyReceipt({ result, onClose }: { result: Receipt; onClose: () => void }) {
  const tx = useTx();
  const [copied, setCopied] = useState("");
  const [error, setError] = useState("");
  async function copy(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
      setError("");
    } catch {
      setCopied("");
      setError(tx("Could not copy. Try again."));
    }
  }

  return (
    <Dialog open onOpenChange={(_, details) => details.cancel()}>
      <DialogPopup showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{tx("Link created")}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4 text-sm">
            <bdi className="block [overflow-wrap:anywhere]">{result.machine}</bdi>
            <bdi className="block font-medium [overflow-wrap:anywhere]">{result.title}</bdi>
            <p>
              {result.passcode
                ? tx("Copy the passcode before closing. Send it separately from the link.")
                : tx("Anyone with the link can open it without a passcode.")}
            </p>
            {[result.url, result.passcode].map(
              (value, index) =>
                value && (
                  <div
                    className="flex flex-wrap items-center gap-2"
                    key={index ? "passcode" : "link"}
                  >
                    <textarea
                      readOnly
                      dir="ltr"
                      spellCheck={false}
                      autoComplete="off"
                      rows={index ? 2 : 4}
                      aria-label={index ? tx("Passcode") : tx("Share link")}
                      value={value}
                      onFocus={(e) => e.currentTarget.select()}
                      className="min-w-48 flex-1 resize-none rounded-md border bg-background p-2 font-mono text-xs break-all"
                    />
                    <Button
                      variant={index ? "outline" : "default"}
                      onClick={() =>
                        void copy(value, index ? tx("Passcode copied") : tx("Link copied"))
                      }
                    >
                      {index ? tx("Copy passcode") : tx("Copy link")}
                    </Button>
                  </div>
                ),
            )}
            {result.person && (
              <p className="rounded-lg border bg-muted/40 p-3">
                {tx(
                  "They open the link in a browser and choose Open in Persi to keep a copy. In Persi they can also paste it under Settings > Integrations > Sharing > Receive from a link.",
                )}
              </p>
            )}
            <p role="status">{copied}</p>

            {error && <p role="alert">{error}</p>}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button onClick={onClose}>{tx("Close")}</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
export function LinkGrantDialog({
  environmentId,
  channel,
  title,
  enabled,
  blocker,
  prepare,
  onClose,
  onCreated,
  onStale,
}: Props) {
  const tx = useTx();
  const navigate = useNavigate();
  const person = channel === "person";
  // A recipient's app only takes a link that allows copies.
  const [permission, setPermission] = useState<ShareGrantInput["permission"]>(
    person ? "copy" : "view",
  );
  const [expires, setExpires] = useState(604800);
  const [typed, setTyped] = useState("");
  const [pending, setPending] = useState(false),
    busy = useRef(false);
  const [error, setError] = useState("");
  const source = useEnvironment(environmentId);
  const showReceipt = useContext(ReceiptContext)?.enqueue;
  const active = useRef(enabled);
  useLayoutEffect(() => {
    active.current = enabled;
    return () => {
      active.current = false;
    };
  }, [enabled]);
  const run = useAtomCommand(grant, { reportFailure: false, reportDefect: false });
  const isPublic = channel === "public-link";
  // Only the client can require the person to enter the title. The server
  // separately checks that confirmedTitle exactly matches the frozen title.
  const allowed = !!showReceipt && enabled && (!isPublic || (!!title && typed === title));
  async function create() {
    if (!allowed || busy.current || !showReceipt || !source) return;
    const origin = { environmentId, machine: source.label, relayManaged: source.relayManaged };
    busy.current = true;
    setPending(true);
    setError("");
    let granting = false;
    try {
      const target = await prepare();
      if (!active.current) {
        setError(tx("Connection lost. Try again."));
        return;
      }
      granting = true;
      const value = unwrap(
        await run({
          environmentId,
          input: {
            ...target,
            channel: person ? "private-link" : channel,
            permission,
            expiresInSeconds: expires,
            ...(isPublic ? { confirmedTitle: typed } : {}),
          },
        }),
      );
      if (!value.url || (!isPublic && !value.passcode)) throw new Error();
      showReceipt({
        ...origin,
        title,
        url: value.url,
        ...(value.passcode ? { passcode: value.passcode } : {}),
        // A view-only link offers the recipient no copy, so no steps for keeping one.
        ...(person && permission === "copy" ? { person } : {}),
      });
      onClose();
      onCreated();
    } catch (e) {
      const code = codeOf(e);
      if (
        isRpcTransportError(e) ||
        isTransportConnectionErrorMessage(e instanceof Error ? e.message : null)
      ) {
        if (!granting) {
          setError(tx("Connection lost. Try again."));
          return;
        }
        onCreated();
        showReceipt({
          ...origin,
          warning: tx(
            "Connection lost. Check Sharing before trying again. The link may already exist.",
          ),
        });
        onClose();
        return;
      }
      if (code === "preview_mismatch" && onStale) {
        onClose();
        onStale(code);
        return;
      }
      if (granting && code === "not_found") onStale?.(code);
      if (
        granting &&
        e instanceof Object &&
        "message" in e &&
        e.message === SHARE_ACTIVE_LINK_MESSAGE
      ) {
        // The other link may have been made elsewhere. Refresh so that it can be revoked.
        onCreated();
        setError(
          tx(
            "This bundle already has an active link. Revoke it in Sharing before creating another.",
          ),
        );
        return;
      }
      setError(
        granting && code === "not_found"
          ? tx("This bundle no longer exists.")
          : code === "not-available"
            ? tx("Turn on Web links and connect this machine to Connect.")
            : tx(errors[code === "invalid" ? "failed" : code]),
      );
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy.current) onClose();
      }}
    >
      <DialogPopup showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>
            {person ? tx("Share with a person") : isPublic ? tx("Public link") : tx("Private link")}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4 text-sm">
            <bdi className="block font-medium whitespace-pre-wrap [overflow-wrap:anywhere]">
              {title}
            </bdi>
            <p className="rounded-lg border bg-muted/40 p-3">
              {person
                ? tx(
                    "This makes a private link and a passcode. Send them to the person separately. Anyone with both can open it. Sending to a named Persi account is not available yet.",
                  )
                : isPublic
                  ? tx("Anyone with the link can open it without a passcode.")
                  : tx("Only people with the link and passcode can open it.")}
            </p>
            {blocker === "web-links-off" ? (
              <>
                <WebLinksSetting environmentId={environmentId} enabled={false} disabled={pending} />
                <p className="text-muted-foreground">
                  {tx("Turning Web links on also resumes paused links on this machine.")}
                </p>
              </>
            ) : blocker === "not-linked" ? (
              <div className="space-y-2 rounded-xl border bg-card p-4" role="alert">
                <p>{blockerText(blocker, tx)}</p>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending}
                  onClick={() => {
                    onClose();
                    void navigate({ to: "/settings/machines", search: { machine: environmentId } });
                  }}
                >
                  {tx("Open Machines settings")}
                </Button>
              </div>
            ) : (
              blocker && <p role="alert">{blockerText(blocker, tx)}</p>
            )}
            <fieldset disabled={pending} className="space-y-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="font-medium">
                  {tx("Access")}
                  <select
                    className="mt-2 block w-full rounded-md border bg-background p-2"
                    value={permission}
                    onChange={(e) => setPermission(e.target.value === "copy" ? "copy" : "view")}
                  >
                    <option value="view">{tx("View only")}</option>
                    <option value="copy">{tx("Allow copies")}</option>
                  </select>
                </label>
                <label className="font-medium">
                  {tx("Expires in")}
                  <select
                    className="mt-2 block w-full rounded-md border bg-background p-2"
                    value={expires}
                    onChange={(e) => setExpires(Number(e.target.value))}
                  >
                    {[
                      [3600, tx("1 hour")],
                      [86400, tx("1 day")],
                      [604800, tx("7 days")],
                      [2592000, tx("30 days")],
                      [7776000, tx("90 days")],
                    ].map(([n, label]) => (
                      <option key={n} value={n}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {permission === "copy" && (
                <p className="text-muted-foreground">
                  {tx("Recipients can download the zip or open a copy in Persi.")}
                </p>
              )}
              {isPublic && (
                <label className="block font-medium">
                  {tx("Type the exact title to confirm")}
                  <input
                    autoComplete="off"
                    className="mt-2 block w-full rounded-md border bg-background px-3 py-2"
                    value={typed}
                    onChange={(e) => setTyped(e.target.value)}
                  />
                </label>
              )}
            </fieldset>
            {error && (
              <p role="alert" className="text-destructive-foreground">
                {error}
              </p>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button disabled={pending} variant="outline" onClick={onClose}>
            {tx("Cancel")}
          </Button>

          <Button disabled={!allowed || pending} onClick={() => void create()}>
            {pending ? tx("Loading…") : tx("Create link")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function useLinkEnvironment(environmentId: EnvironmentId) {
  const environment = useEnvironment(environmentId);
  const cloud = usePrimaryCloudLinkState();
  // The route to another machine says nothing about its Connect link.
  // When we cannot read that machine's status the grant RPC checks it.
  const primary = cloud.target?.environmentId === environmentId;
  const linked =
    primary && cloud.data
      ? cloud.data.linked && cloud.data.managedTunnelActive !== false
      : undefined;
  const pending = primary && linked === undefined && cloud.isPending;
  const setting = environment?.serverConfig?.settings.shareWebLinks;
  const serving = setting && (pending ? undefined : (linked ?? true));
  return { environment, setting, linked, serving, pending };
}

export function LinkActions({
  environmentId,
  title,
  prepare,
  onCreated,
  onStale,
  disabled = false,
  person = false,
  size = "sm",
}: Pick<Props, "environmentId" | "title" | "prepare" | "onCreated" | "onStale"> & {
  disabled?: boolean;
  /** Also offer "Share with a person". */
  person?: boolean;
  size?: "sm" | "default";
}) {
  const tx = useTx();
  const [channel, setChannel] = useState<LinkMode | null>(null);
  const { environment, setting, linked, pending } = useLinkEnvironment(environmentId);
  const canGrant = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  // Do not issue a one-time passcode that the queue would immediately discard.
  const receipts = useContext(ReceiptContext);
  const account = useAtomValue(connectAccountStateAtom);
  const signedOut =
    account === "signed-out" && (receipts?.hostedStatic || environment?.relayManaged);
  // Unknown is not a reason: settings or Connect state still loading says nothing yet.
  const loading = setting === undefined || pending;
  const blocker: LinkBlocker | null = signedOut
    ? "signed-out"
    : loading
      ? null
      : !canGrant
        ? "no-access"
        : environment?.connection.phase !== "connected"
          ? "offline"
          : setting === false
            ? "web-links-off"
            : linked === false
              ? "not-linked"
              : null;
  const enabled = !disabled && !loading && blocker === null;
  // Web links and the Connect link are fixed from the form, so those two still open it.
  const canOpen =
    !disabled && !loading && (enabled || blocker === "web-links-off" || blocker === "not-linked");
  const modes: LinkMode[] = person
    ? ["private-link", "public-link", "person"]
    : ["private-link", "public-link"];
  return (
    <>
      {modes.map((mode) => (
        <Button
          key={mode}
          size={size}
          variant="outline"
          disabled={!canOpen}
          onClick={() => setChannel(mode)}
        >
          {mode === "person"
            ? tx("Share with a person")
            : mode === "public-link"
              ? tx("Public link")
              : tx("Private link")}
        </Button>
      ))}
      {/* Offline also takes the preview and the connection away, so it is said regardless. */}
      {blocker && (blocker === "signed-out" || blocker === "offline" || !disabled) && (
        <span data-link-hint="" className="w-full text-start text-xs text-muted-foreground">
          {blockerText(blocker, tx)}
        </span>
      )}
      {channel && (
        <LinkGrantDialog
          {...{
            environmentId,
            title,
            channel,
            prepare,
            enabled,
            blocker,
            onCreated,
            onStale,
          }}
          onClose={() => setChannel(null)}
        />
      )}
    </>
  );
}

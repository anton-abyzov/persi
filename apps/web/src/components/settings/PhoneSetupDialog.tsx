import { useTx } from "../../i18n";
import { Button, InlineButton } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { QRCodeSvg } from "../ui/qr-code";
import { describePhoneNetworkHint, type PhonePairingAddress } from "./PairPhone.logic";

export type PhoneSetupCode =
  | { readonly status: "ready"; readonly url: string; readonly expiresAt: string }
  | { readonly status: "expired" | "route-changed" };

/**
 * Connecting a phone with a QR code, for a person without an account: the code
 * beside what to do on the phone. While this computer has no address a phone
 * can reach, it names what to turn on and offers the button. The phone's own
 * controls are named here with the exact labels its app shows.
 */
export function PhoneSetupDialog(props: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly address: PhonePairingAddress | null;
  readonly code: PhoneSetupCode | null;
  readonly canPair: boolean;
  readonly isCreating: boolean;
  readonly error: string | null;
  /** This window shows the Network access and Tailscale HTTPS switches (the desktop app). */
  readonly hasAccessControls: boolean;
  /** Goes to the Network access and Tailscale HTTPS switches. */
  readonly onShowAccessSettings: () => void;
  /** Turns Network access on from here. Without it the dialog only shows where the switch is. */
  readonly onTurnOnNetworkAccess?: (() => void) | undefined;
  readonly onGenerate: () => void;
  readonly onCopyAddress: () => void;
  readonly onCopyCode: () => void;
}) {
  const tx = useTx();
  const { address, code, canPair } = props;
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="max-w-xl" data-testid="phone-qr-dialog">
        <DialogHeader>
          <DialogTitle>{tx("Connect with a QR code")}</DialogTitle>
          <DialogDescription>
            {tx("No account needed. The phone connects straight to this computer.")}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            {!canPair ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {tx(
                  "This window cannot make a QR code. Reopen Persi with access to this computer.",
                )}
              </p>
            ) : address === null ? (
              <TurnOnAddress hasAccessControls={props.hasAccessControls} />
            ) : (
              <>
                <div className="flex flex-col gap-4 rounded-xl border border-border/60 bg-card/60 p-3 sm:flex-row sm:items-start sm:p-4">
                  <CodePicture
                    code={code}
                    isCreating={props.isCreating}
                    onGenerate={props.onGenerate}
                  />
                  <PhoneSteps address={address} />
                </div>
                {props.error ? (
                  <p role="alert" className="text-sm text-destructive-foreground">
                    {props.error}
                  </p>
                ) : null}
                <p className="text-sm text-muted-foreground">
                  {tx(
                    "One QR code connects one computer. For another computer, show a QR code there too. Computers linked to this one may join by themselves.",
                  )}
                </p>
                <p className="border-t border-border/60 pt-3 text-xs text-muted-foreground">
                  {tx(
                    "Not connecting? Open this address in the phone's browser. If it does not load, the phone cannot reach this computer yet.",
                  )}{" "}
                  <span className="break-all text-foreground">{address.httpBaseUrl}</span>{" "}
                  <InlineButton tone="muted" onClick={props.onCopyAddress}>
                    {tx("Copy computer address")}
                  </InlineButton>
                </p>
              </>
            )}
          </div>
        </DialogPanel>
        {canPair && address === null && props.hasAccessControls ? (
          <DialogFooter>
            <Button variant="outline" onClick={props.onShowAccessSettings}>
              {props.onTurnOnNetworkAccess
                ? tx("Set up Tailscale HTTPS")
                : tx("Show Network access and Tailscale HTTPS")}
            </Button>
            {props.onTurnOnNetworkAccess ? (
              <Button onClick={props.onTurnOnNetworkAccess}>{tx("Turn on Network access")}</Button>
            ) : null}
          </DialogFooter>
        ) : canPair && address !== null && code?.status === "ready" ? (
          <DialogFooter>
            <Button variant="outline" onClick={props.onCopyCode}>
              {tx("Copy connection link")}
            </Button>
          </DialogFooter>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

/** The code with its expiry, or in its place why there is none and the button for a new one. */
function CodePicture({
  code,
  isCreating,
  onGenerate,
}: {
  readonly code: PhoneSetupCode | null;
  readonly isCreating: boolean;
  readonly onGenerate: () => void;
}) {
  const tx = useTx();
  if (code?.status === "ready") {
    return (
      <div className="flex w-48 shrink-0 flex-col items-center gap-1.5 self-center sm:self-start">
        <div className="rounded-lg bg-white p-1.5">
          <QRCodeSvg
            value={code.url}
            size={176}
            level="M"
            marginSize={1}
            title={tx("QR code for the Persi phone app")}
          />
        </div>
        <p className="text-center text-xs text-muted-foreground">
          {tx("Works once, until {time}", { time: code.expiresAt })}
        </p>
      </div>
    );
  }
  return (
    <div className="flex size-48 shrink-0 flex-col items-center justify-center gap-3 self-center rounded-lg border border-dashed border-border p-3 text-center sm:self-start">
      {code !== null ? (
        <p role="status" className="text-xs text-muted-foreground">
          {code.status === "expired"
            ? tx("This QR code expired. Show a new one when the phone is ready.")
            : tx("This computer's address changed. Show a new QR code for it.")}
        </p>
      ) : null}
      <Button size="sm" disabled={isCreating} onClick={onGenerate}>
        {isCreating
          ? tx("Creating…")
          : code === null
            ? tx("Show QR code")
            : tx("Show a new QR code")}
      </Button>
    </div>
  );
}

function PhoneSteps({ address }: { readonly address: PhonePairingAddress }) {
  const tx = useTx();
  const steps = [
    { text: tx("Get Persi on the phone: search for it in the App Store or Google Play.") },
    { text: tx(describePhoneNetworkHint(address.hint)) },
    {
      text: tx(
        "Open Persi. On an iPhone, tap “Connect your computers”, then “Scan QR code”. On Android, tap “Connect with a QR code or link”.",
      ),
      note: tx("Already using Persi on this phone? Go to Settings > “Add another computer”."),
    },
  ];
  return (
    <ol className="flex min-w-0 flex-1 flex-col gap-2.5">
      {steps.map((step, index) => (
        <li key={step.text} className="flex items-start gap-2.5 text-sm">
          <span
            aria-hidden
            className="mt-px grid size-5 shrink-0 place-items-center rounded-full border border-border text-2xs font-semibold text-muted-foreground"
          >
            {index + 1}
          </span>
          <span className="min-w-0 text-foreground">
            {step.text}
            {step.note ? (
              <span className="mt-1 block text-xs text-muted-foreground">{step.note}</span>
            ) : null}
          </span>
        </li>
      ))}
    </ol>
  );
}

function TurnOnAddress({ hasAccessControls }: { readonly hasAccessControls: boolean }) {
  const tx = useTx();
  if (!hasAccessControls) {
    return (
      <p className="text-sm text-muted-foreground">
        {tx(
          "This window cannot change how this computer is reached. Open Persi on this computer and turn on Network access or Tailscale HTTPS there, or sign in to Persi, which needs neither.",
        )}
      </p>
    );
  }
  return (
    <div className="text-sm text-muted-foreground">
      <p>{tx("Your phone needs an address for this computer. Turn on one of these first:")}</p>
      <ul className="mt-2 list-disc space-y-1 pl-5">
        <li>{tx("Network access, for a phone on the same Wi-Fi or network.")}</li>
        <li>{tx("Tailscale HTTPS, for a phone on your Tailscale network, anywhere.")}</li>
      </ul>
    </div>
  );
}

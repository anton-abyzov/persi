// Connecting a phone from the desktop, over one invented machine (2086). Query:
//   ?scene=add-account|add-no-account|card|qr-tailnet|qr-lan|qr-expired|qr-no-address
//          |handoff|handoff-menu|handoff-no-address&theme=light|dark
// verify.mjs opens each scene, clicks through the handoff and takes screenshots.
import { AuthStandardClientScopes, type EnvironmentId } from "@specweave-studio/contracts";
import { StrictMode, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

import { AddDeviceDialog } from "../../src/components/settings/AddDeviceDialog";
import type { MachineSetup } from "../../src/components/settings/MachineSummary";
import { PairPhoneSettings } from "../../src/components/settings/PairPhoneSettings";
import { PhoneConnectSettings } from "../../src/components/settings/PhoneConnectSettings";
import { PhoneSetupDialog } from "../../src/components/settings/PhoneSetupDialog";
import { setLocalePreference } from "../../src/i18n";
import { ADDRESS, ENVIRONMENT, LAN_ADDRESS } from "./mocks";
import "./fixture.css";

const query = new URLSearchParams(location.search);
const scene = query.get("scene") ?? "add-account";
document.documentElement.classList.toggle("dark", query.get("theme") === "dark");
setLocalePreference("en");

const nothing = () => undefined;
const base = {
  connectLocked: false,
  lock: null,
  error: null,
  retry: nothing,
  busy: false,
  signIn: nothing,
  turnOn: nothing,
  dismissPhoneStep: nothing,
};
const signedIn: MachineSetup = {
  ...base,
  connect: { kind: "on", account: "sam@example.com" },
  phones: 0,
  step: { kind: "add-phone" },
};
const noAccount: MachineSetup = {
  ...base,
  connect: { kind: "unavailable" },
  phones: null,
  step: { kind: "done" },
};
const ENV = ENVIRONMENT as EnvironmentId;

const add = (setup: MachineSetup) => (
  <AddDeviceDialog
    environmentId={ENV}
    open
    onOpenChange={nothing}
    setup={setup}
    onShowFallback={nothing}
  />
);
const qr = (props: Partial<Parameters<typeof PhoneSetupDialog>[0]>) => (
  <PhoneSetupDialog
    open
    onOpenChange={nothing}
    address={{ httpBaseUrl: ADDRESS, hint: "tailnet" }}
    code={{ status: "ready", url: `${ADDRESS}pair#token=EXAMPLE12345`, expiresAt: "10:46 PM" }}
    canPair
    isCreating={false}
    error={null}
    hasAccessControls
    onShowAccessSettings={nothing}
    onTurnOnNetworkAccess={nothing}
    onGenerate={nothing}
    onCopyAddress={nothing}
    onCopyCode={nothing}
    {...props}
  />
);

/**
 * The real handoff: "Show QR code" in the add dialog, answered by the row on Settings > Machines.
 * From the account menu that page mounts after the press and reads its addresses a moment later.
 */
function Handoff({ menu = false, address = true }: { menu?: boolean; address?: boolean }) {
  const [adding, setAdding] = useState(true);
  const [onPage, setOnPage] = useState(!menu);
  const [loaded, setLoaded] = useState(!menu);
  const [reachable, setReachable] = useState(address);
  useEffect(() => {
    if (!onPage || loaded) return;
    const timer = setTimeout(() => setLoaded(true), 300);
    return () => clearTimeout(timer);
  }, [onPage, loaded]);
  return (
    <>
      {onPage ? (
        <PhoneConnectSettings
          setup={signedIn}
          pairRow={
            <PairPhoneSettings
              endpoint={null}
              serverEndpoints={
                loaded && reachable ? [{ kind: "tailnet", httpBaseUrl: ADDRESS }] : undefined
              }
              canCreateLinks={loaded}
              delegatableScopes={AuthStandardClientScopes}
              onPairingLinkCreated={nothing}
              hasAccessControls
              onShowAccessSettings={nothing}
              onTurnOnNetworkAccess={() => setReachable(true)}
              loaded={loaded}
              folded
            />
          }
        />
      ) : null}
      <AddDeviceDialog
        environmentId={ENV}
        open={adding}
        onOpenChange={setAdding}
        setup={signedIn}
        onShowFallback={() => setOnPage(true)}
      />
    </>
  );
}

const scenes: Record<string, () => ReactNode> = {
  "add-account": () => add(signedIn),
  "add-no-account": () => add(noAccount),
  card: () => <PhoneConnectSettings setup={signedIn} />,
  "qr-tailnet": () => qr({}),
  "qr-lan": () => qr({ address: { httpBaseUrl: LAN_ADDRESS, hint: "same-network" } }),
  "qr-expired": () => qr({ code: { status: "expired" } }),
  "qr-no-address": () => qr({ address: null, code: null }),
  handoff: () => <Handoff />,
  "handoff-menu": () => <Handoff menu />,
  "handoff-no-address": () => <Handoff address={false} />,
};

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <section data-scene={scene} className="mx-auto max-w-3xl p-6">
      {scenes[scene]!()}
    </section>
  </StrictMode>,
);

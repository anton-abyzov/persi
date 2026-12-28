// The parts of Settings > Machines that are not about other machines, left out or thinned (2081).
import type { ReactNode } from "react";

import {
  type FleetInventoryComposition,
  StudioFleetConnections,
} from "../../src/components/settings/StudioFleetConnections";
import type { MachinesPageParts } from "../../src/components/settings/ThisMachineAdvanced";
import { HERE, savedMachineIds } from "./mocks";

/**
 * The real one builds every part of the page from this machine's own server. Only its
 * `otherMachines` part matters here, and that is the app's own StudioFleetConnections with the
 * page's own cards.
 */
export function ConnectionsSettings({
  additionalMachines,
  renderMachine,
  renderLayout,
}: FleetInventoryComposition & {
  readonly renderLayout: (parts: MachinesPageParts) => ReactNode;
}) {
  return renderLayout({
    otherMachines: (
      <StudioFleetConnections
        {...(renderMachine ? { renderMachine } : {})}
        additionalMachines={additionalMachines}
        environmentId={HERE}
        savedEnvironmentIds={savedMachineIds}
      />
    ),
    pairPhone: null,
    thisMachine: null,
    savedConnections: null,
    routing: null,
  });
}

/** No setup answer, so the page leaves its own summary out. */
export const MachineSetupState = ({
  children,
}: {
  readonly children: (setup: null) => ReactNode;
}) => children(null);

const nothing = () => null;
export const MachineSummary = nothing;
export const AccountJoinCard = nothing;
export const AwayAccessRequestsAll = nothing;
export const CloudEnvironmentsSection = nothing;
export const CommandLineCard = nothing;
export const ConnectDevicesSection = nothing;
export const HandoffModeSettings = nothing;
export const MachineWorkGrants = nothing;
export const PhoneConnectSettings = nothing;
export const RemoteWaitingDevices = nothing;
export const ScreenShareSettings = nothing;
export const ThisMachineAdvanced = nothing;
export const WaitingJoinCodes = nothing;
export const isPhoneConnectShown = () => false;

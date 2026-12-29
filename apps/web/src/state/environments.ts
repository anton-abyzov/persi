import { useAtomValue } from "@effect/atom-react";
import {
  connectionCatalogDisplayUrl,
  hasRelayRoute,
  type EnvironmentPresentation as BaseEnvironmentPresentation,
} from "@specweave-studio/client-runtime/connection";
import { Discovery } from "@specweave-studio/client-runtime/relay";
import type { EnvironmentFacts as BaseEnvironmentFacts } from "@specweave-studio/client-runtime/state/presentation";
import type { EnvironmentId } from "@specweave-studio/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { useMemo } from "react";

import {
  type ConnectAccountState,
  connectAccountStateAtom,
  connectSignInShown,
} from "../cloud/connectAccountState";
import { environmentCatalog } from "../connection/catalog";
import { isDesktopLocalConnectionTarget, isWslConnectionTarget } from "../connection/desktopLocal";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { txNow, useLocale } from "../i18n";
import { translateDeviceRefusal } from "../studio/connectDevices.logic";
import {
  environmentFacts,
  environmentPresentations,
  environmentSummaries,
  useEnvironmentPresentation,
  type WithoutProviders,
} from "./presentation";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { relayEnvironmentDiscovery } from "./relay";
import { usePreparedConnection } from "./session";

interface EnvironmentLabels {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly displayUrl: string | null;
  readonly relayManaged: boolean;
}

export interface EnvironmentPresentation extends BaseEnvironmentPresentation, EnvironmentLabels {}
export interface EnvironmentFacts extends BaseEnvironmentFacts, EnvironmentLabels {}

const deviceRefusalText = (message: string) => translateDeviceRefusal(message, txNow);

/**
 * The connection with its sign-in mark dropped unless Clerk says signed out
 * (1417). Until then the refusal is a startup step, neither a sign-in to ask
 * for nor this machine refusing the window, so its "authentication" reason
 * goes with it and every word keyed on that reason waits too.
 */
export function gateConnectSignIn<
  T extends { readonly connectSignInRequired?: boolean; readonly blockedReason?: string },
>(connection: T, account: ConnectAccountState): T {
  if (connection.connectSignInRequired === undefined) return connection;
  if (connectSignInShown(connection.connectSignInRequired, account)) return connection;
  const { connectSignInRequired: _dropped, blockedReason, ...rest } = connection;
  return (
    blockedReason === undefined || blockedReason === "authentication"
      ? rest
      : { ...rest, blockedReason }
  ) as T;
}

export function projectEnvironmentPresentation<
  T extends Pick<BaseEnvironmentPresentation, "entry" | "connection">,
>(
  environmentId: EnvironmentId,
  presentation: T,
  account: ConnectAccountState,
): T & EnvironmentLabels {
  const gated = gateConnectSignIn(presentation.connection, account);
  const error = gated.error;
  return {
    ...presentation,
    // The device gate's refusal, in this window's language (1327).
    connection: error ? { ...gated, error: deviceRefusalText(error) } : gated,
    environmentId,
    label: presentation.entry.target.label,
    displayUrl: connectionCatalogDisplayUrl(presentation.entry),
    relayManaged: hasRelayRoute(presentation.entry),
  };
}

interface Environments<Projected, Base> {
  readonly isReady: boolean;
  readonly networkStatus: Atom.Type<typeof environmentCatalog.networkStatusValueAtom>;
  readonly environments: ReadonlyArray<Projected>;
  readonly presentationById: ReadonlyMap<EnvironmentId, Base>;
}

export function useEnvironments(): Environments<
  EnvironmentPresentation,
  BaseEnvironmentPresentation
>;
export function useEnvironments(
  options: WithoutProviders,
): Environments<EnvironmentFacts, BaseEnvironmentFacts>;
export function useEnvironments(
  options?: WithoutProviders,
): Environments<
  EnvironmentPresentation | EnvironmentFacts,
  BaseEnvironmentPresentation | BaseEnvironmentFacts
> {
  // Kept out of the compiler, which would drop `locale` from the memo keys.
  "use no memo";
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const networkStatus = useAtomValue(environmentCatalog.networkStatusValueAtom);
  const source: Atom.Atom<
    ReadonlyMap<EnvironmentId, BaseEnvironmentPresentation | BaseEnvironmentFacts>
  > =
    options === undefined
      ? environmentPresentations.presentationsAtom
      : environmentFacts.factsByIdAtom;
  const presentationById = useAtomValue(source);
  const account = useAtomValue(connectAccountStateAtom);
  // A refusal is said in the window's language, so a language change redraws it.
  const locale = useLocale();

  const environments = useMemo(
    () =>
      [...presentationById.entries()].map(([environmentId, presentation]) =>
        projectEnvironmentPresentation(environmentId, presentation, account),
      ),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- locale changes the projected text
    [presentationById, account, locale],
  );

  return {
    isReady: catalog.isReady,
    networkStatus,
    environments,
    presentationById,
  };
}

/**
 * The machines as they are now, for code that runs after a wait and cannot use
 * the list a render captured.
 */
export function readEnvironments(): ReadonlyArray<EnvironmentPresentation> {
  const account = appAtomRegistry.get(connectAccountStateAtom);
  return [...appAtomRegistry.get(environmentPresentations.presentationsAtom).entries()].map(
    ([environmentId, presentation]) =>
      projectEnvironmentPresentation(environmentId, presentation, account),
  );
}

/** What a project list needs to know about a machine. */
export interface MachinePlace {
  readonly environmentId: EnvironmentId;
  /** The label it was saved under. */
  readonly label: string;
  /** A sandbox on this device (desktop-local, WSL): a copy here, not another machine. */
  readonly desktopLocal: boolean;
  readonly wsl: boolean;
}

/**
 * The saved machines, without their connection or server state: those change many times a
 * minute and move nothing here, so a reader of this list renders only when it does change.
 */
const machinePlacesAtom = Atom.make((get): ReadonlyArray<MachinePlace> =>
  [...get(environmentCatalog.catalogValueAtom).entries].map(([environmentId, { target }]) => ({
    environmentId,
    label: target.label,
    desktopLocal: isDesktopLocalConnectionTarget(target),
    wsl: isWslConnectionTarget(target),
  })),
).pipe(
  Atom.withEquality<ReadonlyArray<MachinePlace>>(
    (kept, next) =>
      kept.length === next.length &&
      kept.every((machine, index) => {
        const other = next[index]!;
        return (
          machine.environmentId === other.environmentId &&
          machine.label === other.label &&
          machine.desktopLocal === other.desktopLocal &&
          machine.wsl === other.wsl
        );
      }),
  ),
  Atom.withLabel("machine-places"),
);

export function useMachinePlaces(): ReadonlyArray<MachinePlace> {
  return useAtomValue(machinePlacesAtom);
}

export function readMachinePlaces(): ReadonlyArray<MachinePlace> {
  return appAtomRegistry.get(machinePlacesAtom);
}

export function usePrimaryEnvironmentId(): EnvironmentId | null {
  return useAtomValue(primaryEnvironmentIdAtom);
}

export function readPrimaryEnvironmentId(): EnvironmentId | null {
  return appAtomRegistry.get(primaryEnvironmentIdAtom);
}

export function useEnvironment(environmentId: EnvironmentId | null): EnvironmentPresentation | null;
export function useEnvironment(
  environmentId: EnvironmentId | null,
  options: WithoutProviders,
): EnvironmentFacts | null;
export function useEnvironment(
  environmentId: EnvironmentId | null,
  options?: WithoutProviders,
): EnvironmentPresentation | EnvironmentFacts | null;
export function useEnvironment(
  environmentId: EnvironmentId | null,
  options?: WithoutProviders,
): EnvironmentPresentation | EnvironmentFacts | null {
  const { presentation } = useEnvironmentPresentation(environmentId, options);
  const account = useAtomValue(connectAccountStateAtom);
  return useMemo(
    () =>
      environmentId === null || presentation === null
        ? null
        : projectEnvironmentPresentation(environmentId, presentation, account),
    [environmentId, presentation, account],
  );
}

export function usePrimaryEnvironment(): EnvironmentPresentation | null;
export function usePrimaryEnvironment(options: WithoutProviders): EnvironmentFacts | null;
export function usePrimaryEnvironment(
  options?: WithoutProviders,
): EnvironmentPresentation | EnvironmentFacts | null {
  return useEnvironment(usePrimaryEnvironmentId(), options);
}

export function useEnvironmentHttpBaseUrl(environmentId: EnvironmentId | null): string | null {
  const prepared = usePreparedConnection(environmentId);
  return Option.isSome(prepared) ? prepared.value.httpBaseUrl : null;
}

export function useRelayEnvironmentDiscovery(): Discovery.RelayEnvironmentDiscoveryState {
  return useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
}

export function useEnvironmentIds() {
  return useAtomValue(environmentSummaries.environmentIdsAtom);
}

export function useEnvironmentIdentities() {
  return useAtomValue(environmentSummaries.identitiesAtom);
}

export function usePullRequestsSupported() {
  return useAtomValue(environmentSummaries.pullRequestsSupportedAtom);
}

export function useEnvironmentMachines() {
  return useAtomValue(environmentSummaries.machineByIdAtom);
}

export function useConnectedEnvironmentIds() {
  return useAtomValue(environmentSummaries.connectedEnvironmentIdsAtom);
}

export {
  environmentReachState,
  isEnvironmentUnreachable,
  unreachableEnvironmentIds,
  useMachineReachStates,
  useUnreachableEnvironmentIds,
  type MachineReachStates,
} from "./machineReach";

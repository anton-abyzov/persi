// @effect-diagnostics globalTimers:off globalDate:off - The connection grace is display timing for UI atoms, outside an Effect runtime.
import {
  resolveEnvironmentMachineKind,
  type EnvironmentMachineKind,
  type EnvironmentId,
  type ServerConfig,
} from "@specweave-studio/contracts";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { AVAILABLE_CONNECTION_STATE, type SupervisorConnectionState } from "../connection/model.ts";
import {
  CONNECTION_WARNING_GRACE_MS,
  connectionCatalogDisplayUrl,
  presentEnvironmentConnection,
  settlingConnectionPresentation,
  type EnvironmentConnectionPhase,
  type EnvironmentPresentation,
} from "../connection/presentation.ts";
import { RECONNECT_GRACE_MS } from "../connection/reach.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import { hasRelayRoute } from "../connection/routes.ts";

function mapsEqual<K, V>(left: ReadonlyMap<K, V>, right: ReadonlyMap<K, V>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const [key, value] of left) {
    if (right.get(key) !== value) {
      return false;
    }
  }
  return true;
}

export function createEnvironmentPresentationAtoms<E>(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly stateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, E>>;
  /** Authoritative live server config, including streamed provider/settings updates. */
  readonly serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  // When each enabled machine that is not connected stops settling. A machine
  // starts settling when the app first sees it and again when it loses its
  // connection or is turned back on.
  const settleUntil = new Map<EnvironmentId, number>();
  const presentationAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const entry = get(input.catalogValueAtom).entries.get(environmentId);
      if (entry === undefined) {
        settleUntil.delete(environmentId);
        return null;
      }
      const state = Option.getOrElse(
        AsyncResult.value(get(input.stateAtom(environmentId))),
        () => AVAILABLE_CONNECTION_STATE,
      );
      let connection =
        entry.unsupportedReason === undefined
          ? presentEnvironmentConnection(state)
          : ({ phase: "unsupported", error: entry.unsupportedReason, traceId: null } as const);
      if (!entry.enabled || connection.phase === "connected") {
        settleUntil.delete(environmentId);
      } else {
        const at = Date.now();
        let until = settleUntil.get(environmentId);
        if (until === undefined) {
          until = at + CONNECTION_WARNING_GRACE_MS;
          settleUntil.set(environmentId, until);
        }
        if (at < until) {
          const settled = settlingConnectionPresentation(connection);
          if (settled !== connection) {
            connection = settled;
            const timer = setTimeout(() => get.refreshSelf(), until - at);
            get.addFinalizer(() => clearTimeout(timer));
          }
        }
        // What a machine without a session reads as changes when its
        // reconnect grace ends (`machineReach`), with no state change to say
        // so. A new presentation then makes every reader judge it again.
        if (connection.lostAt !== undefined && at < connection.lostAt + RECONNECT_GRACE_MS) {
          const timer = setTimeout(
            () => get.refreshSelf(),
            connection.lostAt + RECONNECT_GRACE_MS - at,
          );
          get.addFinalizer(() => clearTimeout(timer));
        }
      }
      return {
        entry,
        connection,
        serverConfig: get(input.serverConfigValueAtom(environmentId)),
      } satisfies EnvironmentPresentation;
    }).pipe(Atom.withLabel(`environment-presentation:${environmentId}`)),
  );

  let previous: ReadonlyMap<EnvironmentId, EnvironmentPresentation> = new Map();
  const presentationsAtom = Atom.make((get) => {
    const next = new Map<EnvironmentId, EnvironmentPresentation>();
    for (const environmentId of get(input.catalogValueAtom).entries.keys()) {
      const presentation = get(presentationAtom(environmentId));
      if (presentation !== null) {
        next.set(environmentId, presentation);
      }
    }
    if (mapsEqual(previous, next)) {
      return previous;
    }
    previous = next;
    return previous;
  }).pipe(Atom.withLabel("environment-presentations"));

  return {
    presentationAtom,
    presentationsAtom,
  };
}

/** A machine's config without what every provider check moves. */
export type ServerConfigFacts = Omit<ServerConfig, "providers" | "usageLimitSources">;

/** A presentation that stays the same object while only provider status moves. */
export interface EnvironmentFacts extends Omit<EnvironmentPresentation, "serverConfig"> {
  readonly serverConfig: ServerConfigFacts | null;
}

function sameEnvironmentFacts(kept: EnvironmentFacts | null, next: EnvironmentFacts | null) {
  if (kept === null || next === null) return kept === next;
  return (
    kept.entry === next.entry &&
    kept.serverConfig === next.serverConfig &&
    // A lost machine is published again, unchanged, when its reconnect grace
    // ends, so that every reader judges it by the clock. Let that through.
    next.connection.lostAt === undefined &&
    Equal.equals(kept.connection, next.connection)
  );
}

/**
 * What a machine is, without its provider status: that moves with every check of
 * every machine, several times a minute, and most of the app does not read it.
 */
export function createEnvironmentFactsAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly presentationAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentPresentation | null>;
  readonly serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  const configFactsAtom = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make((get): ServerConfigFacts | null => {
      const config =
        environmentId === null ? null : get(input.serverConfigValueAtom(environmentId));
      if (config === null) return null;
      const { providers: _providers, usageLimitSources: _usageLimitSources, ...facts } = config;
      return facts;
    }).pipe(
      Atom.withEquality<ServerConfigFacts | null>(Equal.equals),
      Atom.withLabel(`environment-config-facts:${environmentId}`),
    ),
  );
  const factsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): EnvironmentFacts | null => {
      const presentation = get(input.presentationAtom(environmentId));
      return presentation === null
        ? null
        : {
            entry: presentation.entry,
            connection: presentation.connection,
            serverConfig: get(configFactsAtom(environmentId)),
          };
    }).pipe(
      Atom.withEquality(sameEnvironmentFacts),
      Atom.withLabel(`environment-facts:${environmentId}`),
    ),
  );
  const factsByIdAtom = Atom.make((get): ReadonlyMap<EnvironmentId, EnvironmentFacts> => {
    const next = new Map<EnvironmentId, EnvironmentFacts>();
    for (const environmentId of get(input.catalogValueAtom).entries.keys()) {
      const facts = get(factsAtom(environmentId));
      if (facts !== null) next.set(environmentId, facts);
    }
    return next;
  }).pipe(
    Atom.withEquality<ReadonlyMap<EnvironmentId, EnvironmentFacts>>(mapsEqual),
    Atom.withLabel("environment-facts-by-id"),
  );
  const configFactsByIdAtom = Atom.make((get): ReadonlyMap<EnvironmentId, ServerConfigFacts> => {
    const next = new Map<EnvironmentId, ServerConfigFacts>();
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const facts = get(configFactsAtom(environmentId));
      if (facts !== null) next.set(environmentId, facts);
    }
    return next;
  }).pipe(
    Atom.withEquality<ReadonlyMap<EnvironmentId, ServerConfigFacts>>(mapsEqual),
    Atom.withLabel("environment-config-facts-by-id"),
  );
  return { configFactsAtom, factsAtom, factsByIdAtom, configFactsByIdAtom };
}

export interface EnvironmentConnectionSummary {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly displayUrl: string;
  readonly isRelayManaged: boolean;
  readonly isEnabled: boolean;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly connectionError: string | null;
  readonly connectionErrorTraceId: string | null;
}

export function projectEnvironmentConnectionSummary(
  environmentId: EnvironmentId,
  environment: EnvironmentPresentation,
): EnvironmentConnectionSummary {
  return {
    environmentId,
    environmentLabel: environment.entry.target.label,
    displayUrl: connectionCatalogDisplayUrl(environment.entry) ?? "",
    isRelayManaged: hasRelayRoute(environment.entry),
    isEnabled: environment.entry.enabled,
    connectionState: environment.connection.phase,
    connectionError: environment.connection.error,
    connectionErrorTraceId: environment.connection.traceId,
  };
}

// Keep list membership and connection chrome independent of provider/config refreshes.
export function createEnvironmentSummaryAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly presentationAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentPresentation | null>;
}) {
  const environmentIdsAtom = Atom.make((get) => {
    const next = [...get(input.catalogValueAtom).entries.keys()];
    const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
    return previous !== null &&
      previous.length === next.length &&
      next.every((id, index) => id === previous[index])
      ? previous
      : next;
  });
  const identitiesAtom = Atom.make((get) => {
    const next = [...get(input.catalogValueAtom).entries].map(([environmentId, entry]) => ({
      environmentId,
      label: entry.target.label,
    }));
    const previous = Option.getOrNull(
      get.self<ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>>(),
    );
    return previous !== null &&
      previous.length === next.length &&
      next.every(
        (value, index) =>
          value.environmentId === previous[index]?.environmentId &&
          value.label === previous[index]?.label,
      )
      ? previous
      : next;
  });
  const environmentAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const presentation = get(input.presentationAtom(environmentId));
      if (presentation === null) return null;
      const next = projectEnvironmentConnectionSummary(environmentId, presentation);
      const previous = Option.getOrNull(get.self<EnvironmentConnectionSummary | null>());
      // Provider refreshes and transport heartbeats do not change connection UI.
      if (
        previous !== null &&
        previous.environmentId === next.environmentId &&
        previous.environmentLabel === next.environmentLabel &&
        previous.displayUrl === next.displayUrl &&
        previous.isRelayManaged === next.isRelayManaged &&
        previous.isEnabled === next.isEnabled &&
        previous.connectionState === next.connectionState &&
        previous.connectionError === next.connectionError &&
        previous.connectionErrorTraceId === next.connectionErrorTraceId
      )
        return previous;
      return next;
    }),
  );
  const environmentsAtom = Atom.make((get) => {
    const next: Array<EnvironmentConnectionSummary> = [];
    for (const environmentId of get(input.catalogValueAtom).entries.keys()) {
      const environment = get(environmentAtom(environmentId));
      if (environment !== null) next.push(environment);
    }
    const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentConnectionSummary>>());
    return previous !== null &&
      previous.length === next.length &&
      next.every((value, index) => value === previous[index])
      ? previous
      : next;
  }).pipe(Atom.withLabel("environment-connection-summaries"));
  const connectedEnvironmentIdsAtom = Atom.make((get) => {
    const next = get(environmentIdsAtom).filter(
      (id) => get(environmentAtom(id))?.connectionState === "connected",
    );
    const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
    return previous !== null &&
      previous.length === next.length &&
      next.every((id, index) => id === previous[index])
      ? previous
      : next;
  });
  const machineByIdAtom = Atom.make((get) => {
    const next = new Map(
      get(environmentIdsAtom).map(
        (environmentId) =>
          [
            environmentId,
            resolveEnvironmentMachineKind(
              get(input.presentationAtom(environmentId))?.serverConfig ?? null,
            ),
          ] as const,
      ),
    );
    const previous = Option.getOrNull(
      get.self<ReadonlyMap<EnvironmentId, EnvironmentMachineKind>>(),
    );
    return previous !== null && mapsEqual(previous, next) ? previous : next;
  });
  const pullRequestsSupportedAtom = Atom.make((get) =>
    get(environmentIdsAtom).some(
      (environmentId) =>
        get(input.presentationAtom(environmentId))?.serverConfig?.environment.capabilities
          .pullRequests === true,
    ),
  );
  return {
    environmentIdsAtom,
    connectedEnvironmentIdsAtom,
    identitiesAtom,
    environmentsAtom,
    machineByIdAtom,
    pullRequestsSupportedAtom,
  };
}

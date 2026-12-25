import type {
  ServerConfigProviderStatusesPayload,
  ServerConfigStreamEvent,
} from "@specweave-studio/contracts";
import { providerStatusesPatch } from "@specweave-studio/shared/providerStatusPatch";
import * as Equal from "effect/Equal";
import * as Stream from "effect/Stream";

/**
 * Sends each provider list as its difference from the last one this
 * subscription carried. It goes last, after the debounce and anything that
 * resends a snapshot, so what it compares with is what the client holds.
 */
export const withProviderStatusPatches = <E, R>(
  events: Stream.Stream<ServerConfigStreamEvent, E, R>,
): Stream.Stream<ServerConfigStreamEvent, E, R> =>
  events.pipe(
    Stream.mapAccum(
      (): ServerConfigProviderStatusesPayload | null => null,
      (
        sent,
        event,
      ): readonly [
        ServerConfigProviderStatusesPayload | null,
        ReadonlyArray<ServerConfigStreamEvent>,
      ] => {
        if (event.type === "snapshot") {
          const { providers, teamRules } = event.config;
          return [{ providers, ...(teamRules === undefined ? {} : { teamRules }) }, [event]];
        }
        if (event.type !== "providerStatuses" || sent === null) return [sent, [event]];
        // The list can change and change back while an update waits to be sent.
        if (Equal.equals(sent, event.payload)) return [sent, []];
        const payload = providerStatusesPatch(sent.providers, event.payload);
        return [
          event.payload,
          [payload === null ? event : { version: 1, type: "providerStatusesPatched", payload }],
        ];
      },
    ),
  );

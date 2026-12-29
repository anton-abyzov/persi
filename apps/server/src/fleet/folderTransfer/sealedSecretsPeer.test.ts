/**
 * AC-02 of increment 1365: with no linked machine for the copy's destination, an
 * unreachable or older one, or a refusal there, nothing is staged and the error says why.
 * The live peer runs over a stand-in for the fleet link; the key is a made-up string.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  type OrchestratorMcpMachineRef,
} from "@specweave-studio/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as RemoteWorkers from "../RemoteWorkers.ts";
import { SecretsPeer, stageSealedSecrets, type SealedSecretsSource } from "./sealedSecrets.ts";
import * as SealedSecretsPeer from "./sealedSecretsPeer.ts";

const DESTINATION = "env-destination";
const machine = (environmentId: string): OrchestratorMcpMachineRef => ({
  id: "m3",
  label: "M3",
  environmentId: EnvironmentId.make(environmentId),
});
const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  Effect.fail(new OrchestratorMcpFailure({ code, message }));

const world = (link: {
  readonly resolve?: Effect.Effect<OrchestratorMcpMachineRef, OrchestratorMcpFailure>;
  readonly answer: Effect.Effect<Record<string, unknown>, OrchestratorMcpFailure>;
}) => {
  const staged: Array<string> = [];
  const asked: Array<unknown> = [];
  const source: SealedSecretsSource = {
    copyDestination: () => Effect.succeed(DESTINATION),
    copySecrets: () => Effect.die("The plain way is never used for a list of files."),
    copySecretsSealedTo: (_input, sealTo) =>
      Effect.sync(() => {
        staged.push(sealTo);
        return {} as never;
      }),
  };
  const layer = SealedSecretsPeer.layer.pipe(
    Layer.provide(
      Layer.succeed(RemoteWorkers.RemoteWorkers, {
        ...RemoteWorkers.RemoteWorkers.defaultValue(),
        enabled: true,
        resolveMachine: () =>
          (link.resolve ?? Effect.succeed(machine(DESTINATION))).pipe(
            Effect.map((found) => ({ kind: "remote", machine: found }) as const),
          ),
        proxy: (input) =>
          Effect.suspend(() => {
            asked.push(input.arguments);
            return link.answer;
          }),
      } as RemoteWorkers.RemoteWorkersShape),
    ),
  );
  const both = Effect.gen(function* () {
    const peer = yield* SecretsPeer;
    const route = yield* peer.route(DESTINATION);
    const error = yield* stageSealedSecrets(
      source,
      peer,
      { operationId: "copy-1", paths: [".env"], destinationLabel: "M3" } as never,
      1,
    ).pipe(Effect.flip);
    return { route, error };
  }).pipe(Effect.provide(layer));
  return { staged, asked, layer, both, source };
};

describe("a copy whose destination cannot give a receiving key", () => {
  it.effect("stages nothing when no linked machine has that id", () =>
    Effect.gen(function* () {
      for (const resolve of [
        failure("unknown_machine", "No such machine."),
        // Found by name, but it is another machine.
        Effect.succeed(machine("env-elsewhere")),
      ]) {
        const link = world({ resolve, answer: Effect.succeed({ secretsKey: "made-up" }) });
        const { route, error } = yield* link.both;
        expect(route).toEqual({ sealed: false, reason: "not_linked" });
        expect(error).toMatchObject({ code: "refused" });
        expect(error.message).toContain("no link to the copy's destination");
        expect(link.staged).toEqual([]);
        expect(link.asked).toEqual([]);
      }
    }),
  );

  it.effect("stages nothing when the machine is unreachable, too old or refuses", () =>
    Effect.gen(function* () {
      for (const [answer, reason, says] of [
        [failure("machine_unreachable", "M3 is offline."), "unreachable", "M3 is offline."],
        [failure("invalid_request", "Unknown action."), "update_needed", "Unknown action."],
        [failure("invalid_request", ""), "update_needed", "Update Persi there"],
        // An older machine that ignores the question it does not know.
        [Effect.succeed({}), "update_needed", "Update Persi there"],
        [failure("capability_denied", "Not your machine."), "not_allowed", "Not your machine."],
      ] as const) {
        const link = world({ answer });
        const { route, error } = yield* link.both;
        expect(route).toMatchObject({ sealed: false, reason });
        expect(error).toMatchObject({ code: "refused" });
        expect(error.message).toContain(says);
        expect(link.staged).toEqual([]);
      }
    }),
  );

  it.effect("stages with the key the destination gave", () => {
    const link = world({ answer: Effect.succeed({ sealedSecrets: true, secretsKey: "made-up" }) });
    return Effect.gen(function* () {
      const peer = yield* SecretsPeer;
      expect(yield* peer.route(DESTINATION)).toEqual({ sealed: true });
      yield* stageSealedSecrets(
        link.source,
        peer,
        { operationId: "copy-1", paths: [".env"], destinationLabel: "M3" } as never,
        1,
      );
      expect(link.staged).toEqual(["made-up"]);
    }).pipe(Effect.provide(link.layer));
  });
});

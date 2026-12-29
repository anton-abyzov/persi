// @effect-diagnostics nodeBuiltinImport:off - the real files, their modes and their bytes are what is under test.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import { describe, expect, it } from "@effect/vitest";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
} from "@specweave-studio/contracts";
import { HostProcessPlatform } from "@specweave-studio/shared/hostProcess";
import { parseTeamRulesText } from "@specweave-studio/shared/teamRules";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import { join } from "../nodePath.ts";
import { connectFleet, discoverFleet, type FleetTarget, readFleetConfig } from "../studioFleet.ts";
import { fakeStudioMcp } from "./fakeStudioMcp.testkit.ts";
import {
  CONNECT_ORIGIN,
  fakeMachine,
  ORIGIN,
  studioToken,
  target,
} from "./fleetMachine.testkit.ts";
import { loadOrCreateFleetProofKey } from "./fleetProofKey.ts";
import { makeFleetLink, reachFleetMachine } from "./fleetTransport.ts";
import * as FleetTargets from "./FleetTargets.ts";
import {
  addFleetWorkFallback,
  readFleetWorkFallback,
  removeFleetWorkFallbackOf,
} from "./fleetWorkFallback.ts";
import * as FleetWorkerGrants from "./FleetWorkerGrants.ts";
import { removeFleetMachine } from "../studioFleetJoin.ts";
import { buildPhoneRoster } from "./phoneLinks.ts";
import * as RemoteStudioMcpClient from "./RemoteStudioMcpClient.ts";

const both = [CONNECT_ORIGIN, ORIGIN];
const work = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
const everything = new Set([...work, AuthAccessWriteScope]);
const other = { id: "m2", label: "M2", environmentId: "env-m2", url: "https://m2.example.ts.net" };

/** A private home whose fleet file holds M1 over Persi only, with a key-bound token. */
const fixture = async (
  fetcher: typeof fetch,
  options: {
    readonly entry?: Partial<FleetTarget>;
    readonly accept?: (token: string) => void;
  } = {},
) => {
  const baseDir = await NodeFSP.mkdtemp(join(NodeOS.tmpdir(), "studio-fleet-fallback-"));
  const fleetFile = join(baseDir, "studio-fleet.json");
  const fallbackFile = join(baseDir, "studio-fleet-fallback.json");
  const key = await loadOrCreateFleetProofKey(baseDir);
  const token = studioToken({ sid: "management", jkt: key.thumbprint });
  options.accept?.(token);
  const entry = {
    ...target,
    url: CONNECT_ORIGIN,
    managementToken: token,
    scopes: work,
    ...options.entry,
  };
  await NodeFSP.writeFile(fleetFile, JSON.stringify({ version: 1, machines: [other, entry] }), {
    mode: 0o600,
  });
  const link = makeFleetLink({ fetch: fetcher, baseDir });
  return {
    baseDir,
    entry,
    link,
    thumbprint: key.thumbprint,
    fleetFile,
    fallbackFile,
    files: async () => (await NodeFSP.readdir(baseDir)).sort(),
    add: (overrides: { address?: string; check?: boolean } = {}) =>
      addFleetWorkFallback({ baseDir, machine: "m1", address: ORIGIN, link, ...overrides }),
    fallback: (of: FleetTarget = entry) => readFleetWorkFallback(baseDir, of),
    done: () => NodeFSP.rm(baseDir, { recursive: true, force: true }),
  };
};
type Fixture = Awaited<ReturnType<typeof fixture>>;

const scoped = async (made: Promise<Fixture>, run: (f: Fixture) => Promise<void>) => {
  const f = await made;
  try {
    await run(f);
  } finally {
    await f.done();
  }
};

describe("a machine's Tailscale fallback for work", () => {
  it("is saved beside the machine list, which keeps every byte, with no credential sent", async () => {
    const machine = fakeMachine({ origins: both });
    await scoped(fixture(machine.fetcher), async (f) => {
      const list = await NodeFSP.readFile(f.fleetFile, "utf8");
      const files = await f.files();
      expect((await f.add({ check: true })).change).toBe("checked");
      expect(await f.files()).toEqual(files);

      expect((await f.add()).change).toBe("saved");
      expect(await f.fallback()).toBe(ORIGIN);
      expect(JSON.parse(await NodeFSP.readFile(f.fallbackFile, "utf8"))).toEqual({
        version: 1,
        machines: [{ environmentId: "env-m1", connectUrl: CONNECT_ORIGIN, tailscaleUrl: ORIGIN }],
      });
      if (HostProcessPlatform.defaultValue() !== "win32")
        expect((await NodeFSP.stat(f.fallbackFile)).mode & 0o777).toBe(0o600);
      expect((await f.add()).change).toBe("unchanged");
      for (const call of machine.calls) {
        expect(call.url).toBe(`${ORIGIN}/.well-known/studio/environment`);
        expect([call.authorization, call.dpop, call.redirect]).toEqual([null, null, "error"]);
      }

      expect((await removeFleetWorkFallbackOf(f.baseDir, "m1")).removed).toBe(true);
      expect(await f.fallback()).toBeUndefined();
      expect(await NodeFSP.readFile(f.fleetFile, "utf8")).toBe(list);
    });
  });

  it.each([
    {
      name: "answers as another machine",
      machine: () => fakeMachine({ origins: both, environmentId: "env-imposter" }),
      message: "different machine",
    },
    {
      name: "does not answer",
      machine: () => fakeMachine({ origins: both, offline: new Set([ORIGIN]) }),
      message: "unavailable",
    },
    { name: "is not a Tailscale address", address: CONNECT_ORIGIN, message: "ts.net" },
    { name: "belongs to another machine", address: other.url, message: "Another configured" },
    {
      name: "is for a machine with its own",
      entry: { url: "https://old.example.ts.net" },
      message: "already has a Tailscale address",
    },
  ])("saves nothing when the address $name", async ({ machine, entry, address, message }) => {
    const { fetcher } = machine?.() ?? fakeMachine({ origins: both });
    await scoped(fixture(fetcher, entry ? { entry } : {}), async (f) => {
      const files = await f.files();
      await expect(f.add(address === undefined ? {} : { address })).rejects.toThrow(message);
      expect(await f.files()).toEqual(files);
    });
  });

  it("gives no fallback once the machine's address changes or the file is not trusted", async () => {
    await scoped(fixture(fakeMachine({ origins: both }).fetcher), async (f) => {
      await f.add();
      const moved = "https://prod-fedcba9876543210.spec-weave.com";
      expect(await f.fallback({ ...f.entry, url: moved })).toBeUndefined();
      expect(await f.fallback({ ...f.entry, url: ORIGIN })).toBeUndefined();
      expect(await f.fallback()).toBe(ORIGIN);
      if (HostProcessPlatform.defaultValue() !== "win32") {
        await NodeFSP.chmod(f.fallbackFile, 0o666);
        expect(await f.fallback()).toBeUndefined();
        await NodeFSP.chmod(f.fallbackFile, 0o600);
      }
      await NodeFSP.writeFile(f.fallbackFile, '{"version":1,"machines":[{}]}');
      expect(await f.fallback()).toBeUndefined();
      // Nor is a file this module did not write replaced.
      await expect(f.add()).rejects.toThrow();
      expect(await NodeFSP.readFile(f.fallbackFile, "utf8")).toContain("[{}]");
    });
  });

  it.skipIf(HostProcessPlatform.defaultValue() === "win32")(
    "does not come back when a machine is removed while the file is untrusted",
    async () => {
      await scoped(fixture(fakeMachine({ origins: both }).fetcher), async (f) => {
        await f.add();
        await NodeFSP.chmod(f.fallbackFile, 0o666);
        await removeFleetMachine({ baseDir: f.baseDir, machine: "m1" });
        expect(await f.files()).not.toContain("studio-fleet-fallback.json");

        // A link is dropped, never followed.
        const elsewhere = join(f.baseDir, "elsewhere.json");
        await NodeFSP.writeFile(elsewhere, "kept");
        await NodeFSP.symlink(elsewhere, f.fallbackFile);
        expect(await f.fallback()).toBeUndefined();
        await removeFleetMachine({ baseDir: f.baseDir, machine: "m2" });
        expect(await f.files()).not.toContain("studio-fleet-fallback.json");
        expect(await NodeFSP.readFile(elsewhere, "utf8")).toBe("kept");
      });
    },
  );

  it("saves nothing for a machine removed during the check", async () => {
    const machine = fakeMachine({ origins: both });
    const holder: { file?: string } = {};
    const fetcher = (async (url, init) => {
      await NodeFSP.writeFile(holder.file!, JSON.stringify({ version: 1, machines: [other] }));
      return machine.fetcher(url, init);
    }) as typeof fetch;
    await scoped(fixture(fetcher), async (f) => {
      holder.file = f.fleetFile;
      const files = await f.files();
      await expect(f.add()).rejects.toThrow("No configured machine");
      expect(await f.files()).toEqual(files);
    });
  });

  it("is not used while Team rules turn Persi Connect off", async () => {
    const machine = fakeMachine({ origins: both });
    await scoped(fixture(machine.fetcher), async (f) => {
      const parsed = parseTeamRulesText(
        JSON.stringify({ version: 1, owner: "Acme", reach: { connect: false } }),
      );
      if (!parsed.ok) throw new Error(parsed.issues.join());
      const rules = {
        status: "active" as const,
        rules: parsed.rules,
        fingerprint: "3a9f",
        warnings: [],
      };
      const link = { ...f.link, teamRules: () => rules };
      const token = f.entry.managementToken!;
      await expect(
        reachFleetMachine(link, f.entry, { token, workFallback: ORIGIN }),
      ).rejects.toThrow();
      // Nor is one saved, or the address asked.
      const files = await f.files();
      await expect(
        addFleetWorkFallback({ baseDir: f.baseDir, machine: "m1", address: ORIGIN, link }),
      ).rejects.toThrow("turn off");
      expect(await f.files()).toEqual(files);
      expect(machine.calls).toEqual([]);
    });
  });

  describe("does not reach browsers or phones", () => {
    /** Everything a window or a phone learns or asks for about M1, as this server answers it. */
    const seenByPeople = async (f: Fixture) => {
      const config = await readFleetConfig(f.baseDir);
      const { observedAt: _at, ...snapshot } = await discoverFleet(config, undefined, f.link);
      const pairing = await connectFleet(config, "m1", everything, f.link).then(
        (paired) => `paired at ${paired.host}`,
        (error: Error) => error.message,
      );
      const roster = await buildPhoneRoster({
        config,
        fetcher: f.link,
        hub: { environmentId: EnvironmentId.make("env-m4"), label: "M4" },
        phone: { sessionId: "phone", label: "Phone", scopes: everything },
        mint: new Set(["env-m1"]),
        recordMint: async () => undefined,
        now: 0,
      });
      return { snapshot, pairing, roster };
    };

    it.each([
      { persi: "up", offline: new Set<string>() },
      { persi: "down", offline: new Set([CONNECT_ORIGIN]) },
    ])("with Persi $persi", async ({ offline }) => {
      const machine = fakeMachine({ origins: both, offline });
      const made = fixture(machine.fetcher, { accept: machine.acceptManagementToken });
      await scoped(made, async (f) => {
        const before = await seenByPeople(f);
        // A remembered machine is answered for without reading its name again.
        const beforeAgain = await seenByPeople(f);
        await f.add();
        // As in the running server: a work call has just used this shared link.
        const token = f.entry.managementToken!;
        const used = await reachFleetMachine(f.link, f.entry, { token, workFallback: ORIGIN });
        expect(used.origin).toBe(offline.size > 0 ? ORIGIN : CONNECT_ORIGIN);
        machine.calls.length = 0;
        expect(await seenByPeople(f)).toEqual(beforeAgain);
        expect(machine.calls.filter((call) => call.url.startsWith(ORIGIN))).toEqual([]);
        // A fresh link, as after a restart: nothing about M1 is remembered.
        const after = await seenByPeople({
          ...f,
          link: makeFleetLink({ fetch: machine.fetcher, baseDir: f.baseDir }),
        });
        expect(after).toEqual(before);
        const m1 = after.snapshot.machines.find((entry) => entry.id === "m1");
        // The app pairs by itself only with a machine whose url is a Tailscale name.
        expect(m1?.url).toBe(CONNECT_ORIGIN);
        expect(after.roster.machines.find((m) => m.environmentId === "env-m1")?.routes).toEqual([]);
        expect(machine.calls.filter((call) => call.url.startsWith(ORIGIN))).toEqual([]);
        expect(machine.calls.some((call) => call.url.includes("pairing-token"))).toBe(false);
      });
    });

    it("unlike an address in the machine's own entry, which pairs", async () => {
      const machine = fakeMachine({ origins: both });
      const made = fixture(machine.fetcher, {
        accept: machine.acceptManagementToken,
        entry: { url: ORIGIN, connectUrl: CONNECT_ORIGIN },
      });
      await scoped(made, async (f) => {
        const { pairing, roster } = await seenByPeople(f);
        expect(pairing).toBe(`paired at ${ORIGIN}`);
        expect(roster.machines.find((m) => m.environmentId === "env-m1")?.routes).toHaveLength(1);
      });
    });
  });

  it.effect("carries allowed work with the same bound grant, only while saved", () => {
    const offline = new Set<string>();
    const thread = { threadId: "thread-remote" };
    let token = "";
    return Effect.gen(function* () {
      const holder: { remote?: ReturnType<typeof fakeStudioMcp> } = {};
      const f = yield* Effect.acquireRelease(
        Effect.promise(() => fixture((url, init) => holder.remote!.fetcher(url, init))),
        (made) => Effect.promise(() => made.done()),
      );
      const bound = studioToken({ sid: "grant", jkt: f.thumbprint });
      const unbound = "plain-grant";
      const remote = fakeStudioMcp({
        origin: ORIGIN,
        alsoAnswersOn: [CONNECT_ORIGIN],
        offline,
        environmentId: "env-m1",
        tokens: [bound, unbound],
        tools: { studio_thread_read: () => ({ result: { thread } }) },
      });
      holder.remote = remote;
      token = bound;
      const layer = RemoteStudioMcpClient.layer.pipe(
        Layer.provide(
          Layer.mock(FleetWorkerGrants.FleetWorkerGrants)({
            credential: () =>
              Effect.sync(() => ({
                target: f.entry,
                accessToken: token,
                access: "auto" as const,
                expiresAt: "2070-01-01T00:00:00.000Z",
              })),
            reportRejected: () => Effect.void,
            reportAccepted: () => Effect.void,
          }),
        ),
        Layer.provide(
          Layer.succeed(FleetTargets.FleetTargets, {
            load: Effect.promise(() => readFleetConfig(f.baseDir)),
            fetch: remote.fetcher,
            link: f.link,
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const client = yield* RemoteStudioMcpClient.RemoteStudioMcpClient;
        const read = client.call({ machineId: "m1", tool: "studio_thread_read", arguments: {} });
        const toTailscale = () =>
          remote.requests.filter((r) => r.url.startsWith(ORIGIN) && r.authorization !== null);

        yield* Effect.promise(() => f.add());
        expect(yield* read).toEqual({ thread });
        // Persi answers, so it is used.
        expect(toTailscale()).toEqual([]);

        offline.add(CONNECT_ORIGIN);
        // The open session breaks once, then the next call finds the fallback.
        yield* read.pipe(Effect.result);
        expect(yield* read).toEqual({ thread });
        const opened = remote.initializations();
        expect(yield* read).toEqual({ thread });
        expect(remote.initializations()).toBe(opened);
        expect(toTailscale().length).toBeGreaterThan(0);
        for (const request of toTailscale()) {
          expect(request.url).toBe(`${ORIGIN}/mcp`);
          expect(request.authorization).toBe(`DPoP ${bound}`);
        }

        // A grant that is only a password never goes there.
        const sent = toTailscale().length;
        token = unbound;
        expect(Result.isFailure(yield* read.pipe(Effect.result))).toBe(true);
        expect(toTailscale()).toHaveLength(sent);

        // Removing it closes an open session too.
        token = bound;
        expect(yield* read).toEqual({ thread });
        yield* Effect.promise(() => removeFleetWorkFallbackOf(f.baseDir, "m1"));
        const last = toTailscale().length;
        expect(Result.isFailure(yield* read.pipe(Effect.result))).toBe(true);
        expect(toTailscale()).toHaveLength(last);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped);
  });
});

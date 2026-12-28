import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@specweave-studio/contracts";
import type { StudioFleetWorkers, StudioWorkGrant } from "@specweave-studio/contracts/studioFleet";
import {
  type OutgoingAsk,
  type AccessDraft,
  accessInForce,
  draftsAfterAnswer,
  incomingLine,
  liveDraft,
  outgoingAccess,
  outgoingLine,
} from "./machineDirections.logic";
import type { MachineWorkerGrant, MachineWorkHere } from "./machinesSettings.logic";

const m4 = EnvironmentId.make("env-m4");
const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });

const grant = (extra: Partial<StudioWorkGrant> = {}): StudioWorkGrant =>
  ({
    coordinatorEnvironmentId: m4,
    machineLabel: "m4",
    projects: { kind: "all" },
    accounts: { kind: "all" },
    owner: "self",
    hopLimit: 2,
    runtimeCap: "auto",
    expiresAt: null,
    status: "active",
    revokedAt: null,
    interruptAt: null,
    runningThreads: 0,
    legacy: false,
    ...extra,
  }) as StudioWorkGrant;

const here = (extra: Partial<StudioWorkGrant> = {}): MachineWorkHere => ({
  status: extra.status ?? "active",
  label: "",
  detail: "",
  grant: grant(extra),
  projects: [],
  projectsUnreadable: false,
});

describe("incomingLine", () => {
  const line = (workHere: MachineWorkHere | null, durations = true) =>
    incomingLine({ there: "m4", here: "linux-mini", workHere, durations, canSetUp: true });

  it("keeps an active but unusable grant visible with its specific restriction", () => {
    const restricted = line(here({ accounts: { kind: "none" } }));
    expect(restricted).toMatchObject({ allowed: false, action: "stop" });
    expect(restricted.facts).toContain("No sign-ins");
    expect(line(here({ projects: { kind: "listed", projectIds: [] } })).facts).toContain(
      "No projects allowed",
    );
  });

  it("says one sentence with its time limit and Stop", () => {
    const endsAt = "2026-11-20T15:00:00.000Z";
    expect(line(here({ endsAt }))).toEqual({
      allowed: true,
      sentence: "m4 can start work on linux-mini",
      facts: ["All projects", `until ${day(endsAt)}`, "up to Auto"],
      note: null,
      action: "stop",
    });
    expect(line(here()).facts).toEqual(["All projects", "until you stop it", "up to Auto"]);
    // A machine from before time limits names no end for a renewing grant.
    expect(line(here({ renews: true }), false).facts).toEqual(["All projects", "up to Auto"]);
  });

  it("names the day a sign-in that will not renew ends, the earlier of it and the time limit", () => {
    const expiresAt = "2027-01-02T05:11:41.150Z";
    // That machine holds no key to renew with: the access ends by itself on that day.
    expect(line(here({ expiresAt })).facts).toEqual([
      "All projects",
      `until ${day(expiresAt)}`,
      "up to Auto",
    ]);
    expect(line(here({ expiresAt, renews: false })).facts[1]).toBe(`until ${day(expiresAt)}`);
    // It renews: only the owner ends it.
    expect(line(here({ expiresAt, renews: true })).facts[1]).toBe("until you stop it");
    const sooner = "2026-12-10T15:00:00.000Z";
    const later = "2027-03-01T15:00:00.000Z";
    expect(line(here({ expiresAt, endsAt: sooner })).facts[1]).toBe(`until ${day(sooner)}`);
    expect(line(here({ expiresAt, endsAt: later })).facts[1]).toBe(`until ${day(expiresAt)}`);
    expect(line(here({ expiresAt, endsAt: later, renews: true })).facts[1]).toBe(
      `until ${day(later)}`,
    );
  });

  it("says what happened when it ended or was stopped, and offers Allow…", () => {
    const endsAt = "2026-11-20T15:00:00.000Z";
    expect(line(here({ status: "revoked", ended: true, endsAt, revokedAt: endsAt }))).toEqual({
      allowed: false,
      sentence: "m4 can't start work on linux-mini",
      facts: [],
      note: `Time limit ended ${day(endsAt)}.`,
      action: "allow",
    });
    const stopped = line(
      here({
        status: "revoked",
        revokedAt: "2026-11-14T10:00:00.000Z",
        interruptAt: "2026-11-14T10:02:00.000Z",
        runningThreads: 2,
      }),
    );
    expect(stopped.note).toMatch(/^Stopped Nov 14\. 2 running threads stop at .+\.$/u);
    expect(stopped.action).toBe("allow");
  });

  it("offers the first-time setup for a machine never allowed", () => {
    expect(line(null)).toMatchObject({
      sentence: "m4 can't start work on linux-mini",
      facts: [],
      action: "allow-setup",
    });
  });

  it("routes stopped or expired grants with no renewing key through Allow setup instead of a dead Allow", () => {
    const stoppedNoKey = here({
      status: "revoked",
      renews: false,
      revokedAt: "2026-11-14T10:00:00.000Z",
    });
    expect(line(stoppedNoKey)).toMatchObject({
      allowed: false,
      sentence: "m4 can't start work on linux-mini",
      action: "allow-setup",
    });
    expect(line(here({ status: "expired", renews: true }))).toMatchObject({
      action: "allow-setup",
      allowed: false,
    });
    const expiredNoKey = here({ status: "expired", renews: false });
    expect(line(expiredNoKey)).toMatchObject({
      allowed: false,
      sentence: "m4 can't start work on linux-mini",
      action: "allow-setup",
    });
    // When this app cannot reach the other machine, show rejoin guidance with no dead button.
    const cannotSetUp = incomingLine({
      there: "m4",
      here: "linux-mini",
      workHere: stoppedNoKey,
      durations: true,
      canSetUp: false,
    });
    expect(cannotSetUp.action).toBeNull();
    expect(cannotSetUp.note).toContain("Let another of your machines run work here");
  });
});

describe("outgoingLine", () => {
  const workers = (
    status: MachineWorkerGrant["status"],
    extra: Partial<MachineWorkerGrant["workers"]> = {},
  ): MachineWorkerGrant => ({
    status,
    label: "",
    detail: "",
    workers: {
      status: status === "not-allowed" ? "revoked" : "allowed",
      access: "full-access",
      expiresAt: null,
      renewable: true,
      problem: null,
      ...extra,
    } as MachineWorkerGrant["workers"],
  });

  const line = (workers: MachineWorkerGrant | null, canSetUp: boolean, levelOnLine = false) =>
    outgoingLine({ there: "Work laptop", here: "Studio Mac", workers, canSetUp, levelOnLine });

  it("names the access this machine has there, or leaves it to the control on the line", () => {
    expect(line(workers("allowed"), true)).toEqual({
      allowed: true,
      sentence: "Studio Mac can start work on Work laptop",
      facts: ["Full access", "renews by itself"],
      note: null,
      action: null,
    });
    expect(line(workers("allowed"), true, true).facts).toEqual(["renews by itself"]);
  });

  it("names the day access there ends only when this machine cannot renew it", () => {
    const expiresAt = "2027-01-26T15:00:00.000Z";
    const date = new Date(expiresAt).toLocaleDateString(undefined, {
      month: "long",
      day: "numeric",
    });
    expect(line(workers("allowed", { renewable: false, expiresAt }), true, true)).toMatchObject({
      facts: [],
      note: `Ends ${date}. Studio Mac cannot renew it by itself.`,
    });
    expect(line(workers("allowed", { expiresAt }), true, true).note).toBeNull();
    expect(line(workers("allowed", { renewable: false }), true)).toMatchObject({
      facts: ["Full access"],
      note: null,
    });
  });

  it("offers setup without treating an unused direction as a problem, and names who stopped it", () => {
    expect(line(null, true)).toMatchObject({
      sentence: "Studio Mac can't start work on Work laptop",
      facts: [],
      action: "set-up",
    });
    expect(line(workers("not-allowed", { status: "not_allowed" }), false)).toMatchObject({
      note: null,
      action: null,
    });
    expect(line(workers("not-allowed", { status: "revoked" }), false)).toMatchObject({
      note: "Work laptop stopped it.",
      action: null,
    });
    expect(line(workers("not-allowed", { status: "allowed" }), false)).toMatchObject({
      note: "The grant state could not be confirmed. Refresh the machines or allow it again.",
      action: null,
    });
    expect(line(workers("not-allowed", { status: "expiring" }), false)).toMatchObject({
      note: "The grant state could not be confirmed. Refresh the machines or allow it again.",
      action: null,
    });
  });

  it("says where to allow it, with no button, when this app cannot set it up", () => {
    expect(line(null, false)).toEqual({
      allowed: false,
      sentence: "Studio Mac can't start work on Work laptop",
      facts: ["Allow it on Work laptop in Settings > Machines"],
      note: null,
      action: null,
    });
  });
});

describe("asking the other machine", () => {
  const ended = (status: "expired" | "not_allowed", extra: Partial<StudioFleetWorkers> = {}) =>
    ({
      status: "not-allowed",
      label: "",
      detail: "",
      workers: {
        status,
        access: "auto",
        expiresAt: null,
        renewable: false,
        problem: null,
        ...extra,
      },
    }) as MachineWorkerGrant;
  const askedAt = "2026-12-28T13:24:00.000Z";
  const sent = (
    state: "waiting" | "received" | "declined",
    askAgainAt: string | null = null,
  ): OutgoingAsk => ({
    canAsk: true,
    sent: { environmentId: "env-laptop" as never, askedAt, state, askAgainAt } as never,
  });
  const line = (
    workers: MachineWorkerGrant | null,
    ask: OutgoingAsk | null,
    more: { canSetUp?: boolean; onlyThere?: boolean } = {},
  ) =>
    outgoingLine({
      there: "Work laptop",
      here: "Studio Mac",
      workers,
      canSetUp: true,
      levelOnLine: false,
      ask,
      ...more,
    });
  const free: OutgoingAsk = { canAsk: true, sent: null };

  it("offers Ask where this machine cannot be sure to allow itself", () => {
    expect(line(ended("expired"), free).action).toBe("ask");
    expect(line(ended("not_allowed"), free, { onlyThere: true }).action).toBe("ask");
    expect(line(null, free, { canSetUp: false }).action).toBe("ask");
    // A working key here needs nobody else.
    expect(line(ended("not_allowed"), free).action).toBe("set-up");
  });

  it("names the machine, page and button when that machine cannot read an ask", () => {
    const manual = line(ended("expired"), { canAsk: false, sent: null }, { onlyThere: true });
    expect(manual.action).toBeNull();
    expect(manual.note).toBe(
      "Its access ran out. On Work laptop, open Settings > Machines and choose Allow… on Studio Mac's card.",
    );
  });

  it("says how far the ask is, with the manual steps until it was read", () => {
    const waiting = line(ended("expired"), sent("waiting"));
    expect(waiting.action).toBeNull();
    expect(waiting.note).toContain("has not read this yet");
    expect(waiting.note).toContain("On Work laptop, open Settings > Machines");
    expect(line(ended("expired"), sent("received")).note).toBe(
      "Its access ran out. Work laptop has the request. Choose Allow… there.",
    );
    const declined = line(ended("expired"), sent("declined", askedAt));
    expect(declined).toMatchObject({ action: null });
    expect(declined.note).toContain("chose Not now");
    expect(line(ended("expired"), sent("declined")).action).toBe("ask");
  });
});

describe("outgoingAccess", () => {
  const grant = (extra: Partial<StudioFleetWorkers> = {}): StudioFleetWorkers => ({
    status: "allowed",
    access: "auto",
    expiresAt: "2027-01-26T15:00:00.000Z",
    renewable: true,
    problem: null,
    ...extra,
  });
  const picked = (access: AccessDraft["access"], pairingCode = ""): AccessDraft => ({
    access,
    pairingCode,
    over: "auto",
  });
  const view = (
    workers: StudioFleetWorkers,
    draft?: AccessDraft,
    { pairingConfigured = true, canChange = true } = {},
  ) => outgoingAccess({ workers, pairingConfigured, draft, canChange });
  const dated = grant({ renewable: false });

  it("offers nothing on a renewable grant until another level is picked", () => {
    const nothing = { level: "auto", confirm: null, needsCode: false };
    expect(view(grant())).toEqual(nothing);
    expect(view(grant(), picked("auto"))).toEqual(nothing);
    // Its automatic renewal failed, and Persi retries it.
    expect(view(grant({ status: "expiring" }))).toEqual(nothing);
    expect(view(grant(), picked("full-access"))).toEqual({
      level: "full-access",
      confirm: "change",
      needsCode: false,
    });
  });

  it("offers Extend at the level in force on a grant that cannot renew", () => {
    expect(view(dated)).toEqual({
      level: "auto",
      confirm: "extend",
      needsCode: false,
    });
    expect(view(grant({ status: "expiring", renewable: false })).confirm).toBe("extend");
    // One button at a time: changing the level starts a new term too.
    expect(view(dated, picked("full-access")).confirm).toBe("change");
    // With the level unknown there is no same level to send.
    expect(view(grant({ renewable: false, access: null }))).toMatchObject({
      level: null,
      confirm: null,
    });
  });

  it("can take a terminal code when this server has no key, and never waits for it", () => {
    const noKey = { pairingConfigured: false };
    expect(view(dated, undefined, noKey)).toMatchObject({
      confirm: "extend",
      needsCode: true,
    });
    expect(view(dated, picked("auto", "code"), noKey)).toMatchObject({
      confirm: "extend",
    });
    expect(view(dated, picked("full-access", "code"), noKey)).toMatchObject({
      confirm: "change",
      needsCode: true,
    });
    // The key there could not make one: a code is needed even with it.
    expect(view(grant({ renewable: false, problem: "pairing_unavailable" })).needsCode).toBe(true);
    // Nothing to press, so nothing to paste.
    expect(view(grant({ problem: "pairing_unavailable" })).needsCode).toBe(false);
  });

  it("shows the level in force and no button without Manage access", () => {
    expect(view(dated, picked("full-access", "code"), { canChange: false })).toEqual({
      level: "auto",
      confirm: null,
      needsCode: false,
    });
  });

  it("ignores a pick made over a level that changed since, or before anything was allowed", () => {
    expect(view(grant({ access: "approval-required" }), picked("full-access"))).toMatchObject({
      level: "approval-required",
      confirm: null,
    });
    const beforeAllow: AccessDraft = { access: "full-access", pairingCode: "", over: null };
    expect(view(grant(), beforeAllow).level).toBe("auto");
    expect(liveDraft(beforeAllow, grant({ status: "revoked" }))).toBe(beforeAllow);
    expect(accessInForce(grant({ status: "expired" }))).toBeNull();
    // The standalone roster marks none of its drafts, so they stay.
    const unmarked: AccessDraft = { access: "full-access", pairingCode: "" };
    expect(liveDraft(unmarked, grant())).toBe(unmarked);
  });

  it("drops that machine's draft once the change was answered", () => {
    const drafts = { garden: picked("full-access", "code"), attic: picked("auto") };
    expect(draftsAfterAnswer(drafts, "garden")).toEqual({ attic: drafts.attic });
  });
});

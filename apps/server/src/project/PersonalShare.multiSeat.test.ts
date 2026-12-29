// @effect-diagnostics anyUnknownInErrorContext:off -- the seat kit stubs services with loosely typed fakes.
/**
 * The one Persi joining across several seats, end to end in process (1448
 * T-14, D-15, D-16): each seat runs the reconciler and then `LinkedPeerSync`
 * every minute, as the server does. A join saves its copies once per series,
 * merges without loss, writes the link last and is safe to repeat; a lapse
 * pauses; a seat that leaves and comes back joins again without new
 * renamed copies.
 */
import { assert, describe, it } from "@effect/vitest";
import { renamedMemoryName } from "@specweave-studio/shared/personalAssistantMigration";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { unlinkedPersonalIdentity } from "./PersonalPeerSync.ts";
import { personalLinkIdForAccount } from "./personalLinkId.ts";
import {
  linkedTick,
  makeShareSeat,
  type Network,
  pairUp,
  serverRounds,
  type ShareSeat,
  USER,
} from "./personalShare.testkit.ts";

const LINK = personalLinkIdForAccount(USER);

const beforeLink = (seat: ShareSeat) =>
  seat.points.filter((point) => point.reason === "before-link").length;

const hasClashMarkers = (files: Record<string, string>) =>
  Object.values(files).some((content) => /^(<{7}|={7}|>{7})/m.test(content));

const laterThanNow = Effect.map(Clock.currentTimeMillis, (now) =>
  DateTime.formatIso(DateTime.makeUnsafe(now + 1_000)),
);

/** Desktop starts with memory; Laptop has an index and a clashing note; Tower has nothing. */
const trio = Effect.gen(function* () {
  const network: Network = new Map();
  const desktop = yield* makeShareSeat(network, "desktop", "Desktop");
  const laptop = yield* makeShareSeat(network, "laptop", "Laptop");
  const tower = yield* makeShareSeat(network, "tower", "Tower");
  const all = [desktop, laptop, tower];
  for (const seat of all)
    seat.switchOn(
      all.filter((other) => other !== seat).map((other) => other.environmentId),
      seat === desktop ? { start: true } : {},
    );
  pairUp(desktop, laptop);
  pairUp(desktop, tower);
  pairUp(laptop, tower);
  yield* desktop.write("MEMORY.md", "# Memory\n\n- [Notes](notes.md): desktop notes\n");
  yield* desktop.write("notes.md", "Desktop notes.\n");
  yield* desktop.write("travel.md", "Window seat.\n");
  yield* laptop.write("MEMORY.md", "# Memory\n\n- [Notes](notes.md): laptop notes\n");
  yield* laptop.write("notes.md", "Laptop notes.\n");
  return { desktop, laptop, tower, all };
});

describe("PersonalShare: several seats join one Persi", () => {
  it.effect(
    "ends with the same files everywhere, both clashing notes kept, nothing renamed on the starter",
    () =>
      Effect.gen(function* () {
        const { desktop, laptop, tower, all } = yield* trio;
        yield* serverRounds(all, 6);
        for (const seat of all) {
          assert.strictEqual(seat.identity()?.id, LINK);
          assert.deepStrictEqual(seat.members(), ["env-desktop", "env-laptop", "env-tower"]);
        }
        const onDesktop = yield* desktop.contents;
        assert.deepStrictEqual(yield* laptop.contents, onDesktop);
        assert.deepStrictEqual(yield* tower.contents, onDesktop);
        assert.isFalse(hasClashMarkers(onDesktop));
        // The starter's note kept its name; the joiner's clashing note kept its content under its own.
        const laptopNotes = renamedMemoryName("notes.md", "Laptop", laptop.environmentId);
        assert.strictEqual(onDesktop["notes.md"], "Desktop notes.\n");
        assert.strictEqual(onDesktop[laptopNotes], "Laptop notes.\n");
        assert.strictEqual(onDesktop["travel.md"], "Window seat.\n");
        assert.include(onDesktop["MEMORY.md"]!, "desktop notes");
        assert.include(onDesktop["MEMORY.md"]!, laptopNotes);
        // Only the joiner renamed anything.
        assert.isFalse(Object.keys(onDesktop).some((name) => name.includes("desktop")));
        assert.strictEqual(desktop.current().title, "Persi");
        // One before-link point and one database copy per seat for this series.
        for (const seat of all) {
          assert.strictEqual(beforeLink(seat), 1, seat.label);
          assert.lengthOf(seat.snapshots, 1, seat.label);
        }
      }),
  );

  it.effect("a link write that fails is tried again, without a second copy or rename", () =>
    Effect.gen(function* () {
      const { desktop, laptop } = yield* trio;
      const pair = [desktop, laptop];
      laptop.switchOn([desktop.environmentId]);
      desktop.switchOn([laptop.environmentId], { start: true });
      laptop.failNextLinkWrites(1);
      yield* serverRounds(pair, 1);
      // The merge ran and the copies were saved; the link itself was not written.
      assert.notStrictEqual(laptop.identity()?.id, LINK);
      assert.strictEqual(beforeLink(laptop), 1);
      const laptopNotes = renamedMemoryName("notes.md", "Laptop", laptop.environmentId);
      assert.strictEqual((yield* laptop.contents)[laptopNotes], "Laptop notes.\n");
      assert.include(laptop.refusals, "link write failed");
      yield* serverRounds(pair, 3);
      assert.strictEqual(laptop.identity()?.id, LINK);
      assert.deepStrictEqual(desktop.members(), ["env-desktop", "env-laptop"]);
      assert.strictEqual(beforeLink(laptop), 1);
      assert.lengthOf(laptop.snapshots, 1);
      const names = Object.keys(yield* laptop.contents);
      assert.lengthOf(
        names.filter((name) => name !== "notes.md" && name.startsWith("notes")),
        1,
      );
      assert.deepStrictEqual(yield* laptop.contents, yield* desktop.contents);
    }),
  );

  it.effect("an unreadable Connect sign-in pauses a joined seat: it stays, and saves nothing", () =>
    Effect.gen(function* () {
      const { desktop, laptop, tower, all } = yield* trio;
      yield* serverRounds(all, 5);
      assert.strictEqual(laptop.identity()?.id, LINK);
      const points = laptop.points.length;
      const revision = laptop.current().workspaceSettings!.revision;
      laptop.setAccount({ status: "unknown" });
      yield* serverRounds(all, 3);
      assert.strictEqual(laptop.identity()?.id, LINK);
      assert.deepStrictEqual(laptop.members(), ["env-desktop", "env-laptop", "env-tower"]);
      assert.deepStrictEqual(desktop.members(), ["env-desktop", "env-laptop", "env-tower"]);
      assert.deepStrictEqual(tower.members(), ["env-desktop", "env-laptop", "env-tower"]);
      assert.strictEqual(laptop.points.length, points);
      assert.strictEqual(laptop.current().workspaceSettings!.revision, revision);
      const state = (yield* laptop.states.states).get(desktop.environmentId);
      assert.include(state?.detail ?? "", "Paused");
      // Back again: in step, still one before-link point.
      laptop.setAccount({ status: "linked", cloudUserId: USER });
      yield* serverRounds(all, 2);
      assert.strictEqual((yield* laptop.states.states).get(desktop.environmentId)?.state, "joined");
      assert.strictEqual(beforeLink(laptop), 1);
    }),
  );

  it.effect("switched off and on again, a seat joins again without new renamed copies", () =>
    Effect.gen(function* () {
      const { desktop, laptop, tower, all } = yield* trio;
      yield* serverRounds(all, 6);
      const settled = yield* desktop.contents;
      // The owner turns Persi off on Laptop: the switch goes off, then the seat leaves.
      laptop.switchOff();
      yield* laptop.unlink;
      yield* serverRounds(all, 3);
      assert.deepStrictEqual(desktop.members(), ["env-desktop", "env-tower"]);
      assert.deepStrictEqual(tower.members(), ["env-desktop", "env-tower"]);
      assert.notStrictEqual(laptop.identity()?.id, LINK);
      // On again, later than the others noted it left.
      laptop.switchOn([desktop.environmentId, tower.environmentId], {
        enabledAt: yield* laterThanNow,
      });
      yield* serverRounds(all, 5);
      for (const seat of all)
        assert.deepStrictEqual(seat.members(), ["env-desktop", "env-laptop", "env-tower"]);
      const after = yield* laptop.contents;
      assert.deepStrictEqual(after, yield* desktop.contents);
      assert.deepStrictEqual(Object.keys(after).toSorted(), Object.keys(settled).toSorted());
      assert.isFalse(hasClashMarkers(after));
      // A new series: one more before-link point for it, none for the others.
      assert.strictEqual(beforeLink(laptop), 2);
      assert.strictEqual(beforeLink(desktop), 1);
      assert.strictEqual(beforeLink(tower), 1);
    }),
  );
});

/** Deletes a file on `seat` as the owner would before any link: it leaves a tombstone. */
const deleteBeforeLink = (seat: ShareSeat, name: string) =>
  Effect.gen(function* () {
    const file = yield* seat.workspace.readMemory({ projectId: seat.projectId, name });
    yield* seat.workspace.deleteMemory({
      projectId: seat.projectId,
      name,
      expectedRevision: file.revision,
    });
    assert.isDefined((yield* seat.histories.read(seat.projectId)).tombstones[name]);
  });

describe("PersonalShare: the first join honours no deletion made before the link", () => {
  it.effect("a file only one seat holds stays on both, whichever seat deleted its copy", () =>
    Effect.gen(function* () {
      const network: Network = new Map();
      const desktop = yield* makeShareSeat(network, "desktop", "Desktop");
      const laptop = yield* makeShareSeat(network, "laptop", "Laptop");
      desktop.switchOn([laptop.environmentId], { start: true });
      laptop.switchOn([desktop.environmentId]);
      pairUp(desktop, laptop);
      // Copied userdata: both Percys hold the same two files.
      for (const seat of [desktop, laptop]) {
        yield* seat.write("old-trip.md", "Lisbon, May.\n");
        yield* seat.write("packing.md", "Passport, charger.\n");
      }
      // Before linking, the joiner deleted one and the starter the other.
      yield* deleteBeforeLink(laptop, "old-trip.md");
      yield* deleteBeforeLink(desktop, "packing.md");

      yield* serverRounds([desktop, laptop], 6);
      assert.strictEqual(laptop.identity()?.id, LINK);
      assert.deepStrictEqual(desktop.members(), ["env-desktop", "env-laptop"]);
      const expected = { "old-trip.md": "Lisbon, May.\n", "packing.md": "Passport, charger.\n" };
      assert.deepStrictEqual(yield* desktop.contents, expected);
      assert.deepStrictEqual(yield* laptop.contents, expected);
    }),
  );
});

describe("PersonalShare: a copied userdata folder on two machines", () => {
  const runners = (seats: ReadonlyArray<ShareSeat>) =>
    seats.filter((seat) => seat.binding()?.routineOwner !== false).map((seat) => seat.label);

  const copies = Effect.gen(function* () {
    const network: Network = new Map();
    const desktop = yield* makeShareSeat(network, "desktop", "Desktop");
    const clone = yield* makeShareSeat(network, "clone", "Clone", { copiedFrom: "desktop" });
    const tower = yield* makeShareSeat(network, "tower", "Tower");
    pairUp(desktop, clone);
    pairUp(desktop, tower);
    pairUp(clone, tower);
    return { desktop, clone, tower };
  });

  it.effect("leaves one runner when the copy joins: the seat the link started from", () =>
    Effect.gen(function* () {
      const { desktop, clone } = yield* copies;
      desktop.switchOn([clone.environmentId], { start: true });
      clone.switchOn([desktop.environmentId]);
      yield* serverRounds([desktop, clone], 4);
      assert.deepStrictEqual(desktop.members(), ["env-clone", "env-desktop"]);
      assert.deepStrictEqual(clone.members(), ["env-clone", "env-desktop"]);
      assert.deepStrictEqual(runners([desktop, clone]), ["Desktop"]);
    }),
  );

  it.effect("a seat with its own routines stays a runner beside others", () =>
    Effect.gen(function* () {
      const { desktop, tower } = yield* copies;
      desktop.switchOn([tower.environmentId], { start: true });
      tower.switchOn([desktop.environmentId]);
      yield* serverRounds([desktop, tower], 4);
      assert.deepStrictEqual(runners([desktop, tower]), ["Desktop", "Tower"]);
    }),
  );

  it.effect("the runner that leaves and joins again runs again, so the pair never rests both", () =>
    Effect.gen(function* () {
      const { desktop, clone, tower } = yield* copies;
      const all = [clone, desktop, tower];
      const others = (seat: ShareSeat) =>
        all.filter((other) => other !== seat).map((other) => other.environmentId);
      for (const seat of all) seat.switchOn(others(seat), seat === desktop ? { start: true } : {});
      yield* serverRounds(all, 6);
      assert.deepStrictEqual(runners([desktop, clone]), ["Desktop"]);
      desktop.switchOff();
      yield* desktop.unlink;
      yield* serverRounds(all, 3);
      assert.notInclude(clone.members(), "env-desktop");
      desktop.switchOn(others(desktop), { enabledAt: yield* laterThanNow });
      yield* serverRounds(all, 6);
      assert.include(desktop.members(), "env-clone");
      assert.deepStrictEqual(runners([desktop, clone]), ["Desktop"]);
    }),
  );
});

describe("PersonalShare: a copy that left its link before it knew of the other copy", () => {
  it.effect("runs again when it comes back, for the other copy rests", () =>
    Effect.gen(function* () {
      const network: Network = new Map();
      const desktop = yield* makeShareSeat(network, "desktop", "Desktop");
      const clone = yield* makeShareSeat(network, "clone", "Clone", { copiedFrom: "desktop" });
      const tower = yield* makeShareSeat(network, "tower", "Tower");
      const all = [clone, desktop, tower];
      pairUp(desktop, clone);
      pairUp(desktop, tower);
      pairUp(clone, tower);
      const others = (seat: ShareSeat) =>
        all.filter((other) => other !== seat).map((other) => other.environmentId);
      tower.switchOn(others(tower), { start: true });
      desktop.switchOn(others(desktop));
      yield* serverRounds([desktop, tower], 4);
      // The copy joins through Tower while Desktop is away, so Desktop never lists it.
      desktop.setOnline(false);
      clone.switchOn(others(clone));
      yield* serverRounds([clone, tower], 4);
      assert.notInclude(desktop.members(), "env-clone");
      desktop.switchOff();
      yield* desktop.unlink;
      desktop.setOnline(true);
      yield* serverRounds([clone, tower], 3);
      desktop.switchOn(others(desktop), { enabledAt: yield* laterThanNow });
      yield* serverRounds(all, 8);
      assert.include(desktop.members(), "env-tower");
      assert.notStrictEqual(
        [desktop, clone].filter(
          (seat) => seat.current().workspaceSettings?.coordinatorBinding?.routineOwner !== false,
        ).length,
        0,
      );
    }),
  );
});

describe("PersonalShare: a copy that left its link before the runner was recorded", () => {
  it.effect("runs again as before when it comes back, so the pair never rests both", () =>
    Effect.gen(function* () {
      const network: Network = new Map();
      const desktop = yield* makeShareSeat(network, "desktop", "Desktop");
      const clone = yield* makeShareSeat(network, "clone", "Clone", { copiedFrom: "desktop" });
      const tower = yield* makeShareSeat(network, "tower", "Tower");
      const all = [clone, desktop, tower];
      pairUp(desktop, clone);
      pairUp(desktop, tower);
      pairUp(clone, tower);
      const others = (seat: ShareSeat) =>
        all.filter((other) => other !== seat).map((other) => other.environmentId);
      for (const seat of all) seat.switchOn(others(seat), seat === desktop ? { start: true } : {});
      yield* serverRounds(all, 6);
      desktop.switchOff();
      yield* desktop.unlink;
      yield* serverRounds(all, 3);
      // As a version from before the record left it: the former link does not say who ran.
      const settings = desktop.current().workspaceSettings!;
      yield* desktop.projects.update({
        projectId: desktop.projectId,
        workspaceSettings: {
          expectedRevision: settings.revision,
          coordinatorBinding: {
            ...settings.coordinatorBinding!,
            formerLinks: settings.coordinatorBinding!.formerLinks!.map(
              ({ routineOwner: _unrecorded, ...entry }) => entry,
            ),
          },
        },
      } as never);
      // It is no longer the seat the owner starts from.
      desktop.switchOn(others(desktop), { enabledAt: yield* laterThanNow });
      yield* serverRounds(all, 6);
      assert.include(desktop.members(), "env-clone");
      assert.strictEqual(
        desktop.current().workspaceSettings?.coordinatorBinding?.routineOwner,
        true,
      );
    }),
  );
});

describe("PersonalShare: a machine the owner removed (1448 AC-07)", () => {
  const two = Effect.gen(function* () {
    const network: Network = new Map();
    const desktop = yield* makeShareSeat(network, "desktop", "Desktop");
    const laptop = yield* makeShareSeat(network, "laptop", "Laptop");
    desktop.switchOn([laptop.environmentId], { start: true });
    laptop.switchOn([desktop.environmentId]);
    pairUp(desktop, laptop);
    yield* desktop.write("notes.md", "Desktop notes.\n");
    return { desktop, laptop, all: [desktop, laptop] };
  });

  it.effect(
    "gets nothing and joins nothing while its removal waits, whenever its switch went on",
    () =>
      Effect.gen(function* () {
        const { desktop, laptop, all } = yield* two;
        desktop.setRemoving([laptop.environmentId]);
        laptop.switchOn([desktop.environmentId], { enabledAt: "2099-01-01T00:00:00.000Z" });
        yield* serverRounds(all, 4);
        assert.isTrue(desktop.sent.every((entry) => entry.request.content === undefined));
        assert.isTrue(desktop.received.every((entry) => entry.response?.content === undefined));
        assert.deepStrictEqual(yield* laptop.contents, {});
        assert.notInclude(desktop.members(), "env-laptop");
        desktop.setRemoving([]);
        yield* serverRounds(all, 4);
        assert.deepStrictEqual(desktop.members(), ["env-desktop", "env-laptop"]);
      }),
  );

  const three = Effect.gen(function* () {
    const network: Network = new Map();
    const desktop = yield* makeShareSeat(network, "desktop", "Desktop");
    const laptop = yield* makeShareSeat(network, "laptop", "Laptop");
    const tower = yield* makeShareSeat(network, "tower", "Tower");
    pairUp(desktop, laptop);
    pairUp(desktop, tower);
    pairUp(laptop, tower);
    return { desktop, laptop, tower, all: [desktop, laptop, tower] };
  });
  const REMOVED_AT = "2026-11-20T00:00:00.000Z";
  const BEFORE = "2026-11-19T00:00:00.000Z";
  const AFTER = "2026-11-21T00:00:00.000Z";

  it.effect("is not listed again through a third machine that lists it later", () =>
    Effect.gen(function* () {
      const { desktop, laptop, tower, all } = yield* three;
      desktop.switchOn([tower.environmentId], { start: true });
      tower.switchOn([desktop.environmentId, laptop.environmentId]);
      yield* serverRounds([desktop, tower], 4);
      desktop.setRemoved(laptop.environmentId, REMOVED_AT);
      laptop.switchOn([tower.environmentId], { enabledAt: BEFORE });
      yield* serverRounds(all, 6);
      assert.include(tower.members(), "env-laptop");
      assert.deepStrictEqual(desktop.members(), ["env-desktop", "env-tower"]);
      // The owner turns Persi on there after the removal: it is on the link everywhere.
      laptop.switchOn([tower.environmentId], { enabledAt: AFTER });
      yield* serverRounds(all, 6);
      assert.include(desktop.members(), "env-laptop");
    }),
  );

  it.effect("stays linked with the others when the machine that removed it joins them", () =>
    Effect.gen(function* () {
      const { desktop, laptop, tower, all } = yield* three;
      tower.switchOn([desktop.environmentId, laptop.environmentId], { start: true });
      laptop.switchOn([tower.environmentId], { enabledAt: BEFORE });
      yield* serverRounds([tower, laptop], 4);
      desktop.setRemoved(laptop.environmentId, REMOVED_AT);
      desktop.switchOn([tower.environmentId]);
      yield* serverRounds(all, 8);
      assert.deepStrictEqual(desktop.members(), ["env-desktop", "env-tower"]);
      assert.include(tower.members(), "env-laptop");
      assert.include(laptop.members(), "env-tower");
      assert.isTrue(
        desktop.sent
          .filter((entry) => entry.to === laptop.environmentId)
          .every((entry) => entry.request.content === undefined),
      );
    }),
  );

  it.effect("is not left behind on the link when the machine between the two leaves", () =>
    Effect.gen(function* () {
      const { desktop, laptop, tower, all } = yield* three;
      tower.switchOn([desktop.environmentId, laptop.environmentId], { start: true });
      laptop.switchOn([tower.environmentId], { enabledAt: BEFORE });
      yield* serverRounds([tower, laptop], 4);
      desktop.setRemoved(laptop.environmentId, REMOVED_AT);
      desktop.switchOn([tower.environmentId]);
      yield* serverRounds(all, 8);
      assert.include(laptop.members(), "env-desktop");
      assert.notInclude(desktop.members(), "env-laptop");
      tower.switchOff();
      yield* tower.unlink;
      yield* serverRounds(all, 6);
      assert.deepStrictEqual(desktop.members(), ["env-desktop"]);
      assert.deepStrictEqual(laptop.members(), ["env-laptop"]);
    }),
  );

  it.effect("stays out of a two-machine link until its own switch is turned on again", () =>
    Effect.gen(function* () {
      const { desktop, laptop, all } = yield* two;
      yield* serverRounds(all, 4);
      assert.deepStrictEqual(desktop.members(), ["env-desktop", "env-laptop"]);
      // What `PersonalLinkService.leave` writes when the other machine is removed.
      const settings = desktop.current().workspaceSettings!;
      const removedAt = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
      const left = yield* unlinkedPersonalIdentity(
        desktop.current(),
        desktop.environmentId,
        removedAt,
      );
      yield* desktop.projects.update({
        projectId: desktop.projectId,
        ownership: {
          mode: "unlink",
          expectedRevision: settings.revision,
          logicalProject: left!.logicalProject,
          coordinatorBinding: {
            ...left!.coordinatorBinding,
            removedMembers: [
              { environmentId: laptop.environmentId, projectId: laptop.projectId, removedAt },
            ],
          },
        },
      } as never);
      // Still confirmed on both sides, and still switched on.
      yield* serverRounds(all, 6);
      assert.deepStrictEqual(desktop.members(), ["env-desktop"]);
      assert.deepStrictEqual(laptop.members(), ["env-laptop"]);
      laptop.switchOn([desktop.environmentId], { enabledAt: yield* laterThanNow });
      yield* serverRounds(all, 6);
      assert.deepStrictEqual(desktop.members(), ["env-desktop", "env-laptop"]);
      assert.deepStrictEqual(laptop.members(), ["env-desktop", "env-laptop"]);
    }),
  );
});

describe("PersonalShare: a machine that returns to a link of three (1448 AC-07)", () => {
  const linkedTrio = Effect.gen(function* () {
    const seats = yield* trio;
    yield* serverRounds(seats.all, 6);
    for (const seat of seats.all) assert.lengthOf(seat.members(), 3, seat.label);
    return seats;
  });

  it.effect("stays on the link though the third machine still remembers it as removed", () =>
    Effect.gen(function* () {
      const { desktop, laptop, tower, all } = yield* linkedTrio;
      tower.switchOff();
      yield* tower.unlink;
      yield* serverRounds(all, 3);
      assert.notInclude(desktop.members(), "env-tower");
      assert.notInclude(laptop.members(), "env-tower");
      // It joins again through Desktop while Laptop sleeps, and calls Laptop as it wakes.
      laptop.setOnline(false);
      tower.switchOn([desktop.environmentId], { enabledAt: yield* laterThanNow });
      yield* TestClock.adjust("1 minute");
      yield* serverRounds([desktop, tower], 2);
      assert.lengthOf(tower.members(), 3);
      assert.notInclude(laptop.members(), "env-tower");
      laptop.setOnline(true);
      yield* linkedTick(tower, all);
      assert.lengthOf(tower.members(), 3, "Laptop's old removal unlinked Tower");
      yield* serverRounds(all, 6);
      for (const seat of all) assert.lengthOf(seat.members(), 3, seat.label);
    }),
  );

  it.effect("still unlinks itself for good when the third machine really removed it", () =>
    Effect.gen(function* () {
      const { desktop, laptop, tower, all } = yield* linkedTrio;
      // Tower's owner turned Persi on before the removal, as every real switch says when.
      tower.switchOn([desktop.environmentId, laptop.environmentId], {
        enabledAt: DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)),
      });
      yield* TestClock.adjust("1 minute");
      // What `PersonalLinkService.leave` writes on Laptop when its owner removes Tower.
      const settings = laptop.current().workspaceSettings!;
      const removedAt = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
      yield* laptop.projects.update({
        projectId: laptop.projectId,
        ownership: {
          mode: "remove-member",
          expectedRevision: settings.revision,
          logicalProject: {
            ...settings.logicalProject!,
            members: settings.logicalProject!.members.filter(
              (member) => member.environmentId !== tower.environmentId,
            ),
          },
          coordinatorBinding: {
            ...settings.coordinatorBinding!,
            removedMembers: [
              { environmentId: tower.environmentId, projectId: tower.projectId, removedAt },
            ],
          },
        },
      } as never);
      assert.notInclude(laptop.members(), "env-tower");
      yield* linkedTick(tower, all);
      assert.deepStrictEqual(tower.members(), ["env-tower"]);
      // It may join again through Desktop until Desktop hears of the removal, never for good.
      yield* serverRounds(all, 4);
      assert.deepStrictEqual(desktop.members(), ["env-desktop", "env-laptop"]);
      assert.deepStrictEqual(tower.members(), ["env-tower"]);
    }),
  );
});

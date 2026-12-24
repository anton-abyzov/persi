import { describe, expect, it } from "vite-plus/test";
import {
  MACHINE_ROW_REASONS,
  machineReach,
  machineRowReason,
  machineRowState,
  machineSyncFact,
  machineSyncWords,
  machineUncommitted,
  type MachineRowRole,
  type MachineSyncFact,
  type MachineSyncStatus,
  type MachineSyncText,
} from "./machineRowState";

const row = (role: MachineRowRole, extra: Partial<Parameters<typeof machineRowState>[0]> = {}) =>
  machineRowState({ machine: "rackF", role, reach: "open", ...extra });

describe("machineRowState", () => {
  it("marks the window's own machine as this window, and no other (1427 AC-05)", () => {
    expect(row("linked", { window: true }).window).toBe(true);
    expect(row("independent", { window: true }).window).toBe(true);
    expect(row("linked").window).toBeUndefined();
    // A machine this window cannot open is never the window's own.
    expect(row("linked", { window: true, reach: "never-opened" }).window).toBeUndefined();
  });

  it("greys a machine this window never opened or that refuses it, with the one step on the row", () => {
    for (const reach of ["never-opened", "refused"] as const)
      expect(row("linked", { reach })).toEqual({
        kind: "cannot-open",
        pressable: false,
        label: { text: "This window cannot open {machine}", values: { machine: "rackF" } },
        action: "connect",
        notes: [],
        sync: null,
      });
  });

  it("gives every other machine exactly one state, the first that matches", () => {
    expect(row("independent")).toMatchObject({
      kind: "separate",
      pressable: true,
      label: { text: "Separate project" },
      action: null,
    });
  });

  it("gives every linked machine the same plain row: equals, with no role and no step (AC-01)", () => {
    for (const role of ["linked", "single"] as const)
      expect(row(role)).toEqual({
        kind: "plain",
        pressable: true,
        label: null,
        action: null,
        notes: [],
        sync: null,
      });
  });

  it("keeps an offline machine pressable and keeps its state, with the note first", () => {
    expect(row("linked", { reach: "offline", lastSeen: "2h ago" })).toEqual({
      kind: "plain",
      pressable: true,
      label: null,
      action: null,
      notes: [{ text: "Offline · last seen {time}", values: { time: "2h ago" } }],
      sync: null,
    });
    expect(row("linked", { reach: "offline" }).notes).toEqual([{ text: "Offline" }]);
  });

  it("carries the sync fact it is given, and none on a machine it cannot open", () => {
    const sync = { tone: "same", text: "Same as {shown}", values: { shown: "Laptop E" } } as const;
    expect(row("linked", { sync }).sync).toEqual(sync);
    expect(row("linked", { sync }).sync).toEqual(sync);
    expect(row("linked", { sync, reach: "never-opened" }).sync).toBeNull();
  });

  it("notes a machine whose app is from before Sync, with its version when known", () => {
    expect(row("linked", { needsUpdate: { version: "1.0.360" } }).notes).toEqual([
      { text: "Needs update · {version}", values: { version: "1.0.360" } },
    ]);
    expect(row("linked", { needsUpdate: { version: null } }).notes).toEqual([
      { text: "Needs update" },
    ]);
    expect(
      row("linked", {
        reach: "offline",
        needsUpdate: { version: "1.0.360" },
      }).notes.map((note) => note.text),
    ).toEqual(["Offline", "Needs update · {version}"]);
  });
});

describe("machineReach", () => {
  it("reads the window's reach from the machine's connection", () => {
    expect(machineReach(null)).toBe("never-opened");
    expect(machineReach({ phase: "connected" })).toBe("open");
    expect(machineReach({ phase: "error" })).toBe("refused");
    expect(machineReach({ phase: "unsupported" })).toBe("refused");
    expect(machineReach({ phase: "connecting" })).toBe("offline");
    expect(machineReach({ phase: "disconnected" })).toBe("offline");
  });
});

describe("machineSyncFact", () => {
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  type Repository = MachineSyncStatus["repositories"][number];
  /** A repository at commit A on main, clean, as a machine on this version reports it. */
  const repo = (path: string, extra: Partial<Repository> = {}): Repository => ({
    path,
    branch: "main",
    head: A,
    clean: true,
    uncommitted: 0,
    ...extra,
  });
  const status = (repositories: Repository[], scanLimited = false): MachineSyncStatus => ({
    repositories,
    scanLimited,
  });
  const fact = (
    shown: MachineSyncStatus | null,
    other: MachineSyncStatus | null,
    asOf: string | null = null,
  ) => machineSyncFact({ shown, other, shownName: "Rack F", otherName: "Laptop E", asOf });
  /** The words as an English window shows them. */
  const english = (words: MachineSyncText) =>
    machineSyncWords(words, (text, values) =>
      text.replace(/\{(\w+)\}/gu, (slot, name: string) => values?.[name] ?? slot),
    );
  const chip = (shown: MachineSyncStatus | null, other: MachineSyncStatus | null) => {
    const result = fact(shown, other);
    return { tone: result.tone, text: english(result) };
  };
  const tooltip = (shown: MachineSyncStatus, other: MachineSyncStatus) =>
    (fact(shown, other).repositories ?? []).map(english);

  const one = status([repo(".")]);
  const three = status([repo("."), repo("repositories/acme/site"), repo("repositories/acme/api")]);
  /** The three repositories, one of them changed. */
  const threeWith = (path: string, extra: Partial<Repository>) =>
    status(three.repositories.map((item) => (item.path === path ? { ...item, ...extra } : item)));

  const cases: Array<
    [
      name: string,
      shown: MachineSyncStatus,
      other: MachineSyncStatus,
      tone: MachineSyncFact["tone"],
      text: string,
    ]
  > = [
    ["the same commit everywhere", one, one, "same", "Same as Rack F"],
    [
      "the same commits while the machine shown has uncommitted files",
      status([repo(".", { clean: false, uncommitted: 4 })]),
      one,
      "same",
      "Same commits as Rack F",
    ],
    [
      "another commit, one repository",
      one,
      status([repo(".", { head: B })]),
      "differs",
      "Other commit",
    ],
    [
      "another branch, one repository",
      one,
      status([repo(".", { branch: "feature/x", head: B })]),
      "differs",
      "Other branch",
    ],
    [
      "a detached HEAD at the same commit is another branch",
      one,
      status([repo(".", { branch: null })]),
      "differs",
      "Other branch",
    ],
    [
      "the other machine's uncommitted files, one repository",
      one,
      status([repo(".", { clean: false, uncommitted: 3 })]),
      "differs",
      "3 uncommitted files",
    ],
    [
      "one uncommitted file there",
      one,
      status([repo(".", { clean: false, uncommitted: 1 })]),
      "differs",
      "1 uncommitted file",
    ],
    [
      "another commit in one of three repositories",
      three,
      threeWith("repositories/acme/site", { head: B }),
      "differs",
      "site: Other commit",
    ],
    [
      "another commit in the project folder itself",
      three,
      threeWith(".", { head: B }),
      "differs",
      "Project folder: Other commit",
    ],
    [
      "a repository only on the machine shown",
      three,
      status([repo("."), repo("repositories/acme/site")]),
      "differs",
      "api: Only on Rack F",
    ],
    [
      "a repository only on the other machine",
      status([repo("."), repo("repositories/acme/site")]),
      three,
      "differs",
      "api: Only on Laptop E",
    ],
    [
      "uncommitted files there in one of three repositories",
      three,
      status([
        repo("."),
        repo("repositories/acme/site", { clean: false, uncommitted: 2 }),
        repo("repositories/acme/api"),
      ]),
      "differs",
      "site: 2 uncommitted files",
    ],
    [
      "uncommitted files there in two repositories, added up",
      three,
      status([
        repo(".", { clean: false, uncommitted: 5 }),
        repo("repositories/acme/site", { clean: false, uncommitted: 2 }),
        repo("repositories/acme/api"),
      ]),
      "differs",
      "7 uncommitted files",
    ],
    [
      "several repositories that differ",
      three,
      status([
        repo(".", { head: B }),
        repo("repositories/acme/site", { branch: "dev" }),
        repo("repositories/acme/api"),
      ]),
      "differs",
      "2 of 3 repositories differ",
    ],
  ];
  it.each(cases)("%s", (_case, shown, other, tone, text) => {
    expect(chip(shown, other)).toEqual({ tone, text });
  });

  it("never marks another machine's row for the uncommitted files of the machine shown", () => {
    const dirtyHere = status([
      repo(".", { clean: false, uncommitted: 49 }),
      repo("repositories/acme/site", { clean: false, uncommitted: 1 }),
      repo("repositories/acme/api"),
    ]);
    expect(chip(dirtyHere, three)).toEqual({ tone: "same", text: "Same commits as Rack F" });
    expect(chip(status([repo(".", { clean: false, uncommitted: 2 })]), one).tone).toBe("same");
    // A commit that differs still says so, and only that.
    expect(
      chip(status([repo(".", { clean: false, uncommitted: 2 })]), status([repo(".", { head: B })])),
    ).toEqual({ tone: "differs", text: "Other commit" });
  });

  it("never says 1 of 1: a project of one repository names its one difference", () => {
    for (const other of [
      status([repo(".", { head: B })]),
      status([repo(".", { branch: "dev" })]),
      status([repo(".", { head: B, clean: false, uncommitted: 3 })]),
    ])
      expect(english(fact(one, other))).not.toMatch(/of 1/u);
    // A commit and files at once: the commit is the chip, the files are in the tooltip.
    expect(chip(one, status([repo(".", { head: B, clean: false, uncommitted: 3 })]))).toEqual({
      tone: "differs",
      text: "Other commit",
    });
  });

  it("reads a status from an older version that has no counts, branches or upstream", () => {
    const old = (head: string, clean = true): MachineSyncStatus => ({
      repositories: [{ path: ".", head, clean }],
      scanLimited: false,
    });
    expect(chip(old(A), old(A))).toEqual({ tone: "same", text: "Same as Rack F" });
    expect(chip(old(A), old(A, false))).toEqual({ tone: "differs", text: "Uncommitted files" });
    expect(chip(old(A, false), old(A))).toEqual({ tone: "same", text: "Same commits as Rack F" });
    expect(chip(old(A), old(B))).toEqual({ tone: "differs", text: "Other commit" });
    // A branch one side does not name is no difference: the commits decide.
    expect(chip(one, old(A))).toEqual({ tone: "same", text: "Same as Rack F" });
    // Several repositories with files whose count is not known: no number is made up.
    const oldThree: MachineSyncStatus = {
      repositories: [
        { path: ".", head: A, clean: false },
        { path: "repositories/acme/site", head: A, clean: false },
        { path: "repositories/acme/api", head: A, clean: true },
      ],
      scanLimited: false,
    };
    expect(chip(three, oldThree)).toEqual({ tone: "differs", text: "Uncommitted files" });
  });

  it("says the comparison could not be read when a machine could not read a repository", () => {
    const unread = status([{ path: ".", head: null, clean: false, unread: true }]);
    for (const [shown, other] of [
      [one, unread],
      [unread, one],
    ] as const)
      expect(fact(shown, other)).toEqual({
        tone: "unknown",
        text: "Could not compare: a repository could not be read",
      });
  });

  it("is Not checked yet without a status for both machines, never a guess", () => {
    expect(fact(null, one)).toEqual({ tone: "unknown", text: "Not checked yet" });
    expect(fact(one, null)).toEqual({ tone: "unknown", text: "Not checked yet" });
    expect(fact(null, null)).toEqual({ tone: "unknown", text: "Not checked yet" });
    expect(fact(status([]), status([]))).toEqual({ tone: "unknown", text: "Not checked yet" });
  });

  it("warns that only the project folder was checked when a scan stopped there", () => {
    const limited = status([repo(".")], true);
    for (const [shown, other] of [
      [three, limited],
      [limited, three],
      [one, status([repo(".", { head: B })], true)],
      [limited, limited],
    ] as const)
      expect(chip(shown, other)).toEqual({
        tone: "limited",
        text: "Only the project folder was checked",
      });
    // What the stopped scan did not list is not called missing there.
    expect(tooltip(three, limited)).toEqual(["Project folder: Same commit"]);
    expect(tooltip(limited, three)).toEqual(["Project folder: Same commit"]);
  });

  it("never says Same for a commit it cannot name", () => {
    expect(chip(status([repo(".", { head: null })]), status([repo(".", { head: null })]))).toEqual({
      tone: "differs",
      text: "Other commit",
    });
  });

  it("lists every repository and what it is there in the tooltip, and how far behind", () => {
    const other = status([
      repo(".", { head: B, behind: 9, ahead: 0, upstream: "origin/main", defaultBranch: true }),
      repo("repositories/acme/site", { clean: false, uncommitted: 1 }),
      repo("repositories/acme/web", { branch: "dev", head: B, behind: 1 }),
      repo("repositories/other/web", { head: B, behind: 1 }),
    ]);
    const shown = status([
      repo("."),
      repo("repositories/acme/site"),
      repo("repositories/acme/web"),
      repo("repositories/other/web"),
      repo("repositories/acme/api"),
    ]);
    expect(tooltip(shown, other)).toEqual([
      "Project folder: Other commit",
      "Project folder: 9 commits behind origin",
      "api: Only on Rack F",
      "site: 1 uncommitted file",
      // Two repositories share a last folder: each goes by its whole path.
      "repositories/acme/web: Other branch",
      "repositories/other/web: Other commit",
      "repositories/other/web: 1 commit behind origin",
    ]);
    expect(chip(shown, other)).toEqual({ tone: "differs", text: "4 of 5 repositories differ" });
    // Nothing behind, or not known: no line for it.
    expect(tooltip(one, status([repo(".", { head: B, behind: 0 })]))).toEqual([
      "Project folder: Other commit",
    ]);
  });

  it("adds the time of the last status, to every comparison it made", () => {
    expect(fact(one, one, "14:02")).toMatchObject({
      tone: "same",
      text: "{fact} · as of {time}",
      values: { time: "14:02" },
      parts: { fact: { text: "Same as {shown}", values: { shown: "Rack F" } } },
    });
    const dated = (shown: MachineSyncStatus, other: MachineSyncStatus) =>
      english(fact(shown, other, "14:02"));
    expect(dated(one, one)).toBe("Same as Rack F · as of 14:02");
    expect(dated(one, status([repo(".", { head: B })]))).toBe("Other commit · as of 14:02");
    expect(dated(three, threeWith("repositories/acme/site", { head: B }))).toBe(
      "site: Other commit · as of 14:02",
    );
    expect(dated(three, status([repo(".")], true))).toBe(
      "Only the project folder was checked · as of 14:02",
    );
    // What was not compared has no time.
    expect(fact(null, one, "14:02")).toEqual({ tone: "unknown", text: "Not checked yet" });
  });
});

describe("machineUncommitted", () => {
  it("adds up a machine's uncommitted files, without a count from an older version", () => {
    expect(machineUncommitted(null)).toBeNull();
    expect(
      machineUncommitted({
        repositories: [{ path: ".", head: null, clean: true, uncommitted: 0 }],
        scanLimited: false,
      }),
    ).toBeNull();
    expect(
      machineUncommitted({
        repositories: [
          { path: ".", head: null, clean: false, uncommitted: 49 },
          { path: "a", head: null, clean: false, uncommitted: 16 },
          // A checkout that could not be read has no files to count.
          { path: "b", head: null, clean: false, unread: true },
        ],
        scanLimited: false,
      }),
    ).toEqual({ count: 65 });
    expect(
      machineUncommitted({
        repositories: [
          { path: ".", head: null, clean: false, uncommitted: 2 },
          { path: "a", head: null, clean: false },
        ],
        scanLimited: false,
      }),
    ).toEqual({ count: null });
  });

  it("names them on the row of the machine shown, singular, plural or without a count", () => {
    expect(row("linked", { uncommitted: { count: 65 } }).notes).toEqual([
      { text: "{n} uncommitted files", values: { n: "65" } },
    ]);
    expect(row("linked", { uncommitted: { count: 1 } }).notes).toEqual([
      { text: "1 uncommitted file" },
    ]);
    expect(row("linked", { uncommitted: { count: null } }).notes).toEqual([
      { text: "Uncommitted files" },
    ]);
    expect(row("linked", { uncommitted: null }).notes).toEqual([]);
    // After what keeps the machine from syncing; never on a row this window cannot open.
    expect(
      row("linked", { reach: "offline", uncommitted: { count: 2 } }).notes.map((note) => note.text),
    ).toEqual(["Offline", "{n} uncommitted files"]);
    expect(row("linked", { reach: "never-opened", uncommitted: { count: 2 } }).notes).toEqual([]);
  });
});

describe("machineRowReason (1517)", () => {
  const reason = (extra: Partial<Parameters<typeof machineRowReason>[0]> = {}) =>
    machineRowReason({ machine: "linux-mini", reach: "never-opened", relay: "unknown", ...extra });

  it("says what a phone can do about a machine it cannot open", () => {
    expect(reason({ relay: "online" })).toEqual({
      text: MACHINE_ROW_REASONS.pressConnect,
      values: { machine: "linux-mini" },
    });
    expect(reason({ relay: "offline" })?.text).toBe(MACHINE_ROW_REASONS.relayOffline);
    expect(reason({ relay: "signed-out" })?.text).toBe(MACHINE_ROW_REASONS.signIn);
    expect(reason({ relay: "online", connecting: true })?.text).toBe(
      MACHINE_ROW_REASONS.connecting,
    );
    expect(reason({ relay: "online", failed: true })?.text).toBe(MACHINE_ROW_REASONS.failed);
    // Nothing known: the row keeps "This window cannot open linux-mini".
    expect(reason()).toBeNull();
  });

  it("puts a waiting approval code first, on a greyed row and on an offline one", () => {
    const waiting = {
      text: MACHINE_ROW_REASONS.approval,
      values: { machine: "linux-mini", code: "482913" },
    };
    expect(reason({ approvalCode: "482913", relay: "online", connecting: true })).toEqual(waiting);
    expect(reason({ reach: "refused", approvalCode: "482913" })).toEqual(waiting);
    expect(reason({ reach: "offline", approvalCode: "482913" })).toEqual(waiting);
    // An offline row already says it is offline; a connected one says nothing.
    expect(reason({ reach: "offline", relay: "offline" })).toBeNull();
    expect(reason({ reach: "open", approvalCode: "482913" })).toBeNull();
  });

  it("becomes the label of a greyed row and the first note of an offline one", () => {
    const waiting = { text: MACHINE_ROW_REASONS.approval, values: { code: "1" } };
    expect(row("linked", { reach: "never-opened", reason: waiting }).label).toEqual(waiting);
    expect(row("linked", { reach: "offline", lastSeen: "2h ago", reason: waiting }).notes).toEqual([
      waiting,
      { text: "Offline · last seen {time}", values: { time: "2h ago" } },
    ]);
  });
});

// @effect-diagnostics nodeBuiltinImport:off -- This guard reads the repository's tracked files from disk with git ls-files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";
import {
  labelsIn,
  missingCommands,
  missingSettingsNames,
  normalizeLibraryText,
  type LibraryFeature,
} from "./libraryLint.ts";
import { LIVE_AGENT_NAME } from "./liveAgent/names.ts";

const REPO_ROOT = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
const read = (file: string) => NodeFS.readFileSync(`${REPO_ROOT}${file}`, "utf8");

/** Where the names a person sees come from. Tests and translations would keep an old name alive. */
const APP_SOURCE = /^(?:apps\/(?:web|desktop)|packages\/[^/]+)\/src\/.*\.tsx?$/;
const NOT_APP_TEXT =
  /\.test\.tsx?$|\/_generated\/|\/i18n\/(?:phrases|messages\/(?!en\.ts))|packages\/shared\/src\/(?:settingsMenuLint|libraryLint)/;

/**
 * When one of these fails, the app and the public feature library
 * (persi.dev/docs) disagree. Correct the entry in `docs/library.json`, and the
 * guide it links to, in the same pull request. The commands it names are
 * checked in `apps/server/src/cli/library.guard.test.ts`.
 */
describe("The feature library", () => {
  it("links to guides and headings that exist", () => {
    const script = `${REPO_ROOT}scripts/library-links.mjs`;
    expect(
      NodeChildProcess.execFileSync(process.execPath, [script], { encoding: "utf8" }),
    ).toContain("lead somewhere");
  });

  it("names only settings that the app shows", () => {
    const files = NodeChildProcess.execFileSync(
      "git",
      ["-C", REPO_ROOT, "ls-files", "apps", "packages"],
      {
        encoding: "utf8",
        maxBuffer: 1 << 28,
      },
    )
      .split("\n")
      .filter((file) => APP_SOURCE.test(file) && !NOT_APP_TEXT.test(file))
      .filter((file) => NodeFS.existsSync(`${REPO_ROOT}${file}`));
    const labels = new Set<string>();
    for (const file of files)
      for (const label of labelsIn(read(file).replaceAll("{name}", LIVE_AGENT_NAME)))
        labels.add(label);
    const { features } = JSON.parse(read("docs/library.json")) as { features: LibraryFeature[] };
    const problems = features.flatMap(({ id, where }) =>
      missingSettingsNames(where, labels).map((name) => `${id}: the app has no "${name}"`),
    );
    expect(problems).toEqual([]);
  });
});

describe("The checks behind it", () => {
  const labels = new Set(
    labelsIn('<Row title="Keep awake"><b>Storage</b> "Machines" {tx("Add key…")} "Device hub"'),
  );

  it("finds a setting that was renamed", () => {
    expect(missingSettingsNames("Settings > Machines > Storage > Keep awake", labels)).toEqual([]);
    expect(missingSettingsNames("Settings > Machines > Storage > Stay awake", labels)).toEqual([
      "Stay awake",
    ]);
  });

  it("does not take a name inside a longer sentence for a label", () => {
    const prose = new Set([...labels, ...labelsIn('"Reclaim space removes finished worktrees."')]);
    expect(missingSettingsNames("Settings > Machines > Storage > Reclaim space", prose)).toEqual([
      "Reclaim space",
    ]);
  });

  it("reads a name that is filled in later, whichever way it is written", () => {
    const slots = new Set([...labels, ...labelsIn('tx("Sign in on {machine}", { machine })')]);
    expect(missingSettingsNames("Settings > Machines > Sign in on <machine>", slots)).toEqual([]);
  });

  it("reads names inside prose and skips slots, shortcuts and the phone", () => {
    const check = (where: string) => missingSettingsNames(where, labels);
    expect(check("Settings > Machines > Storage, then Add key… (off by default)")).toEqual([]);
    expect(check("Settings > Machines > Storage, or Cmd/Ctrl+Alt+A")).toEqual([]);
    expect(check("On the phone Settings > Voice")).toEqual([]);
    expect(check("Settings > Machines > turn on Device hub and Agent access")).toEqual([
      "Agent access",
    ]);
  });

  it("writes quotes and ellipses one way", () => {
    expect(normalizeLibraryText("What’s  new…")).toBe("What's new...");
  });

  it("follows a command down to its subcommands", () => {
    const tree = [
      { name: "db", children: [{ name: "query", children: [] }] },
      { name: "plan", children: [] },
    ];
    expect(missingCommands("persi plan now, persi db query", tree)).toEqual([]);
    expect(missingCommands("persi db impossible, persi gone", tree)).toEqual([
      "persi db impossible",
      "persi gone",
    ]);
  });
});

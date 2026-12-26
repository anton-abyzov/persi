// @effect-diagnostics nodeBuiltinImport:off -- This guard reads the repository's tracked files from disk with git ls-files.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import {
  headingIds,
  missingCommands,
  missingSettingsNames,
  normalizeLibraryText,
  type LibraryFeature,
} from "./libraryLint.ts";
import { LIVE_AGENT_NAME } from "./liveAgent/names.ts";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (file: string) => readFileSync(`${REPO_ROOT}${file}`, "utf8");

/** Where the names a person sees come from. Tests and translations would keep an old name alive. */
const APP_SOURCE = /^(?:apps\/(?:web|desktop|server)|packages\/[^/]+)\/src\/.*\.tsx?$/;
const NOT_APP_TEXT =
  /\.test\.tsx?$|\/_generated\/|\/i18n\/(?:phrases|messages\/(?!en\.ts))|packages\/shared\/src\/(?:settingsMenuLint|libraryLint)/;

const features = (JSON.parse(read("docs/library.json")) as { features: LibraryFeature[] }).features;
const sources = execFileSync("git", ["-C", REPO_ROOT, "ls-files", "apps", "packages"], {
  encoding: "utf8",
  maxBuffer: 1 << 28,
})
  .split("\n")
  .filter((file) => APP_SOURCE.test(file) && !NOT_APP_TEXT.test(file))
  .filter((file) => existsSync(`${REPO_ROOT}${file}`));

/**
 * When one of these fails, the app and the public feature library
 * (persi.dev/docs) disagree. Correct the entry in `docs/library.json`, and the
 * guide it links to, in the same pull request.
 */
describe("The feature library", () => {
  it("links to guides and headings that exist", () => {
    const problems: string[] = [];
    for (const { id, guide } of features) {
      if (!guide) continue;
      const [page, heading] = guide.split("#");
      const file = `docs/user/${page}.md`;
      if (!existsSync(`${REPO_ROOT}${file}`)) problems.push(`${id}: ${file} is missing`);
      else if (heading && !headingIds(read(file)).has(heading))
        problems.push(`${id}: ${file} has no heading #${heading}`);
    }
    expect(problems).toEqual([]);
  });

  it("names only settings that the app shows", () => {
    const screens = sources.filter((file) => !file.startsWith("apps/server/"));
    const appText = normalizeLibraryText(screens.map(read).join("\n")).replaceAll(
      "{name}",
      LIVE_AGENT_NAME,
    );
    const problems = features.flatMap(({ id, where }) =>
      missingSettingsNames(where, appText).map((name) => `${id}: the app has no "${name}"`),
    );
    expect(problems).toEqual([]);
  }, 60_000);

  it("names only persi commands that exist", () => {
    const commands = new Set(
      sources
        .filter((file) => file.startsWith("apps/server/src/"))
        .flatMap((file) => [
          ...read(file).matchAll(/(?:Command\.make\(\s*|\bcommand === )"([a-z-]+)"/g),
        ])
        .map((match) => match[1]!),
    );
    const problems = features.flatMap(({ id, where }) =>
      missingCommands(where, commands).map((command) => `${id}: there is no "${command}"`),
    );
    expect(problems).toEqual([]);
  });
});

describe("The checks behind it", () => {
  const app = normalizeLibraryText('title="Keep awake" <b>Storage</b> "Machines" "Add key…"');

  it("finds a setting that was renamed", () => {
    expect(missingSettingsNames("Settings > Machines > Storage > Keep awake", app)).toEqual([]);
    expect(missingSettingsNames("Settings > Machines > Storage > Stay awake", app)).toEqual([
      "Stay awake",
    ]);
  });

  it("reads names inside prose and skips slots, shortcuts and the phone", () => {
    expect(
      missingSettingsNames("Settings > Machines > Storage, then Add key… (off by default)", app),
    ).toEqual([]);
    expect(missingSettingsNames("Settings > Machines > Storage, or Cmd/Ctrl+Alt+A", app)).toEqual(
      [],
    );
    expect(missingSettingsNames("On the phone Settings > Voice", app)).toEqual([]);
  });

  it("finds a command that was removed", () => {
    expect(missingCommands("Terminal: persi plan, persi gone", new Set(["plan"]))).toEqual([
      "persi gone",
    ]);
  });

  it("makes heading ids the way the docs site does", () => {
    expect([...headingIds("# Add a key\n## What's new?\n## What's new?")]).toEqual([
      "add-a-key",
      "whats-new",
      "whats-new-1",
    ]);
  });
});

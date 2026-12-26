// @effect-diagnostics nodeBuiltinImport:off -- This guard reads the feature library and the route files from disk.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import {
  missingSlashNames,
  type LibraryFeature,
  type SlashNames,
} from "@specweave-studio/shared/libraryLint";
import { isUsageLimitsCommand } from "@specweave-studio/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import { parseClaudeShipCommand } from "../components/chat/claudeShip.logic";
import { forkCommandItem } from "../components/chat/composerSlashCommandSearch";
import { parseComposerAppCommand } from "./composerAppCommands";

const SRC = new URL("../", import.meta.url);

/** Commands the web app passes on. The guard in `apps/server/src/cli` checks this one for Codex. */
const AGENT_COMMANDS = new Set(["/goal"]);

const isCommand = (text: string) =>
  parseComposerAppCommand(text) !== null ||
  forkCommandItem((phrase) => phrase).label === text ||
  isUsageLimitsCommand(text) ||
  parseClaudeShipCommand(text) !== null ||
  AGENT_COMMANDS.has(text);

/** The addresses the route files declare. */
const pages = new Set(
  NodeFS.readdirSync(new URL("routes/", SRC))
    .filter((file) => file.endsWith(".tsx") && !file.endsWith(".test.tsx"))
    .flatMap((file) =>
      [
        ...NodeFS.readFileSync(new URL(`routes/${file}`, SRC), "utf8").matchAll(
          /createFileRoute\("([^"]+)"/g,
        ),
      ].map((match) => match[1]!),
    ),
);

const { features } = JSON.parse(
  NodeFS.readFileSync(NodeURL.fileURLToPath(new URL("../../../docs/library.json", SRC)), "utf8"),
) as { features: LibraryFeature[] };

const problemsWith = (names: SlashNames) =>
  features.flatMap(({ id, where }) =>
    missingSlashNames(where, names).map((name) => `${id}: the app has no ${name}`),
  );

/** When this fails, correct the entry in `docs/library.json` and the guide it links to. */
describe("The feature library (docs/library.json)", () => {
  it("names only commands and pages that the app has", () => {
    expect(problemsWith({ isCommand, pages })).toEqual([]);
  });

  it("names the entry when a command is removed, though a page has the same name", () => {
    expect(pages.has("/status")).toBe(true);
    const withoutStatus = (text: string) => text !== "/status" && isCommand(text);
    expect(problemsWith({ isCommand: withoutStatus, pages })).toEqual([
      "slash-commands: the app has no /status",
    ]);
  });

  it("names the entry when a page moves to another address", () => {
    const moved = new Set([...pages].map((page) => (page === "/welcome" ? "/setup" : page)));
    expect(problemsWith({ isCommand, pages: moved })).toEqual([
      "welcome-wizard: the app has no /welcome address",
    ]);
  });

  it("does not take the slash in a shortcut for a command", () => {
    const none = { isCommand: () => false, pages: new Set<string>() };
    expect(
      missingSlashNames("Cmd/Ctrl+K, Find a thread (/), https://persi.dev/docs", none),
    ).toEqual([]);
  });
});

// @effect-diagnostics nodeBuiltinImport:off -- This guard reads the feature library from disk.
import * as NodeFS from "node:fs";
import {
  missingCommands,
  type CommandNode,
  type LibraryFeature,
} from "@specweave-studio/shared/libraryLint";
import type { Command } from "effect/cli";
import { describe, expect, it } from "vite-plus/test";

import { makeCli } from "../binCli.ts";
import { parseCodexGoalCommand } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";

const childrenOf = (command: Command.Command.Any): CommandNode[] =>
  command.subcommands
    .flatMap((group) => group.commands)
    .map((child) => ({ name: child.name, children: childrenOf(child) }));

/** The commands `bin.ts` handles itself, before the command tree is built. */
const commandsBeforeTheTree = (source: string): CommandNode[] =>
  [...source.matchAll(/\bcommand === "([a-z-]+)"/g)].map((match) => ({
    name: match[1]!,
    children: [],
  }));

describe("The feature library (docs/library.json)", () => {
  const bin = NodeFS.readFileSync(new URL("../bin.ts", import.meta.url), "utf8");
  // Published builds have the cloud configuration, and with it `connect` and its subcommands.
  const tree = [...childrenOf(makeCli({ cloudEnabled: true })), ...commandsBeforeTheTree(bin)];

  const { features } = JSON.parse(
    NodeFS.readFileSync(new URL("../../../../docs/library.json", import.meta.url), "utf8"),
  ) as { features: LibraryFeature[] };
  const problemsWith = (commands: readonly CommandNode[]) =>
    features.flatMap(({ id, where }) =>
      missingCommands(where, commands).map((command) => `${id}: there is no "${command}"`),
    );
  const without = (parent: string, child: string) =>
    tree.map((command) =>
      command.name === parent
        ? { ...command, children: command.children.filter(({ name }) => name !== child) }
        : command,
    );

  it("names only persi commands that the CLI has", () => {
    expect(problemsWith(tree)).toEqual([]);
  });

  it("names /goal only while the Codex adapter reads it", () => {
    const naming = features.filter(({ where }) => /(?<![\w/])\/goal\b/.test(where));
    const ids = naming.map(({ id }) => id);
    expect(ids).toContain("thread-goal");
    expect(parseCodexGoalCommand("/goal"), `${ids.join(", ")}: Codex has no /goal`).not.toBeNull();
  });

  it("names the entry when the second of two joined commands is removed", () => {
    expect(problemsWith(without("rules", "explain"))).toContain(
      'team-rules: there is no "persi rules explain"',
    );
  });

  it("names the entry when a command loses its only subcommand", () => {
    const withoutSetup = without("browser", "setup");
    expect(withoutSetup.find(({ name }) => name === "browser")!.children).toEqual([]);
    expect(problemsWith(withoutSetup)).toContain(
      'linux-browser-setup: there is no "persi browser setup"',
    );
  });

  it("notices a subcommand and a command that were removed", () => {
    const withoutQuery = without("db", "query");
    expect(missingCommands("persi db query", tree)).toEqual([]);
    expect(missingCommands("persi db query", withoutQuery)).toEqual(["persi db query"]);
    expect(
      missingCommands(
        "persi db query",
        tree.filter((command) => command.name !== "db"),
      ),
    ).toEqual(["persi db"]);
  });

  it("knows the subcommands of connect and the commands bin.ts handles", () => {
    expect(missingCommands("persi connect link, persi connect gone", tree)).toEqual([
      "persi connect gone",
    ]);
    const withoutDispatch = commandsBeforeTheTree(bin.replaceAll('"managed-agents"', '"gone"'));
    expect(missingCommands("persi managed-agents", commandsBeforeTheTree(bin))).toEqual([]);
    expect(missingCommands("persi managed-agents", withoutDispatch)).toEqual([
      "persi managed-agents",
    ]);
  });
});

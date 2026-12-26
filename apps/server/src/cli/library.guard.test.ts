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

const childrenOf = (command: Command.Command.Any): CommandNode[] =>
  command.subcommands
    .flatMap((group) => group.commands)
    .map((child) => ({ name: child.name, children: childrenOf(child) }));

/** Handled in `bin.ts` before the command tree is built. */
const BEFORE_THE_TREE: CommandNode[] = [{ name: "managed-agents", children: [] }];

describe("The feature library (docs/library.json)", () => {
  const tree = [...childrenOf(makeCli()), ...BEFORE_THE_TREE];

  it("names only persi commands that the CLI has", () => {
    const { features } = JSON.parse(
      NodeFS.readFileSync(new URL("../../../../docs/library.json", import.meta.url), "utf8"),
    ) as { features: LibraryFeature[] };
    const problems = features.flatMap(({ id, where }) =>
      missingCommands(where, tree).map((command) => `${id}: there is no "${command}"`),
    );
    expect(problems).toEqual([]);
  });

  it("notices a subcommand and a command that were removed", () => {
    const withoutQuery = tree.map((command) =>
      command.name === "db"
        ? { ...command, children: command.children.filter((child) => child.name !== "query") }
        : command,
    );
    expect(missingCommands("persi db query", tree)).toEqual([]);
    expect(missingCommands("persi db query", withoutQuery)).toEqual(["persi db query"]);
    expect(
      missingCommands(
        "persi db query",
        tree.filter((command) => command.name !== "db"),
      ),
    ).toEqual(["persi db"]);
  });
});

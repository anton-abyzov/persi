import assert from "node:assert/strict";
import { test } from "node:test";

import nativeWireParity from "./invariants/native-wire-parity.mjs";
import providerSpawnSitesListed from "./invariants/provider-spawn-sites-listed.mjs";

const tree = (files) => ({ files: Object.keys(files), read: (file) => files[file] });

const CONTRACT = {
  "packages/contracts/src/pets.ts":
    'export const PetKind = Schema.Literals(["cat", "dog", "bird", "fish", "lizard"]);\n',
};
const WIRE = "apps/ios/SWCKit/Sources/SWCWire/Pets.swift";
const missing = (swift) =>
  nativeWireParity.run(tree({ ...CONTRACT, [WIRE]: swift })).map((item) => item.message);

test("a phone's list that leaves out a contract member is reported", () => {
  const found = missing("enum Known: String {\n  case cat, dog, bird, fish\n}\n");
  assert.equal(found.length, 1);
  assert.match(found[0], /leaves out "lizard"/u);
});

test("a full list, a stated gap and an unrelated list pass", () => {
  assert.deepEqual(missing("enum Known: String {\n  case cat, dog, bird, fish, lizard\n}\n"), []);
  assert.deepEqual(
    missing(
      "// lizard: no phone screen shows one.\nenum Known: String {\n  case cat, dog, bird, fish\n}\n",
    ),
    [],
  );
  // A comment elsewhere, or a name without a reason, does not count.
  const found = "enum Known: String {\n  case cat, dog, bird, fish\n}\n";
  assert.equal(
    missing(`${found}${"\n".repeat(20)}// lizard: no phone screen shows one.\n`).length,
    1,
  );
  assert.equal(missing(`// lizard\n${found}`).length, 1);
  assert.deepEqual(missing('let sizes = ["small", "medium", "large", "huge"]\n'), []);
});

test("a reason covers its own list only, and two lists have two names", () => {
  const two =
    "// lizard: not shown.\nenum One: String {\n  case cat, dog, bird, fish\n}\nenum Two: String {\n  case cat, dog, bird, fish\n}\n";
  const run = (swift) => nativeWireParity.run(tree({ ...CONTRACT, [WIRE]: swift }));
  assert.deepEqual(
    run(two).map((item) => item.symbol),
    ["enum Two"],
  );
  assert.deepEqual(
    run(two.replace(/^.*\n/u, "")).map((item) => item.symbol),
    ["enum One", "enum Two"],
  );
});

const LIST = "apps/server/src/provider/providerSpawnSites.ts";
const list = (agents, probes) => `export const PROVIDER_SPAWN_SCAN_DIRECTORIES = ["provider"];
export const PROCESS_SPAWN_PATTERN = /\\bspawn\\(/u;
export const PROVIDER_PROCESS_SPAWN_SITES = {
${agents.map((file) => `  "${file}": "agent",`).join("\n")}
};
export const NON_AGENT_PROVIDER_SPAWNS = {
${probes.map((file) => `  "${file}": "probe",`).join("\n")}
};
`;
const spawns = (files) =>
  providerSpawnSitesListed.run(tree(files)).map((item) => [item.file, item.message.split(" ")[0]]);

test("a provider file that starts a process must be in the list", () => {
  const files = {
    [LIST]: list(["provider/run.ts"], []),
    "apps/server/src/provider/run.ts": "spawn(bin);\n",
    "apps/server/src/provider/probe.ts": "spawn(git);\n",
    "apps/server/src/provider/probe.test.ts": "spawn(git);\n",
    "apps/server/src/other/tool.ts": "spawn(git);\n",
  };
  assert.deepEqual(spawns(files), [[LIST, "provider/probe.ts"]]);
  assert.deepEqual(
    spawns({ ...files, [LIST]: list(["provider/run.ts"], ["provider/probe.ts"]) }),
    [],
  );
});

test("quote style does not switch the check off", () => {
  const files = { "apps/server/src/provider/probe.ts": "spawn(git);\n" };
  assert.equal(
    spawns({ ...files, [LIST]: list([], []).replace('["provider"]', "['provider']") }).length,
    1,
  );
});

test("a listed file that starts nothing is reported", () => {
  const found = spawns({ [LIST]: list([], ["provider/gone.ts"]) });
  assert.equal(found.length, 1);
  assert.equal(found[0][1], "provider/gone.ts");
});

test("a list the check cannot read is reported, a missing one is not", () => {
  assert.equal(spawns({ [LIST]: "export const OTHER = {};\n" }).length, 1);
  assert.deepEqual(spawns({ "apps/server/src/provider/run.ts": "spawn(bin);\n" }), []);
});

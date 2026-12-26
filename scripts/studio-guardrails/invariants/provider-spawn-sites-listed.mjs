// Every file in the provider directories that starts a process is listed in providerSpawnSites.ts,
// either as one that runs an agent (and hides the browser from it) or as a probe that does not.
const ROOT = "apps/server/src/";
const LIST = `${ROOT}provider/providerSpawnSites.ts`;
const TEST_ONLY = /\.test\.|\.testkit\.|\.fixture\.|\.testFixtures\.|\/testing\/|\/testkit\//u;
const RECORDS = ["PROVIDER_PROCESS_SPAWN_SITES", "NON_AGENT_PROVIDER_SPAWNS"];

/** The source of `export const <name> = ...`, up to the next export. */
const block = (text, name) => {
  const start = text.search(new RegExp(`export const ${name}\\b`, "u"));
  if (start < 0) return undefined;
  const next = text.indexOf("\nexport const ", start + 1);
  return text.slice(text.indexOf("=", start), next < 0 ? undefined : next);
};
const lineOf = (text, index) => text.slice(0, index).split("\n").length;

export default {
  name: "provider-spawn-sites-listed",
  source: import.meta.filename,
  reads: new RegExp(
    `^(?!.*(?:${TEST_ONLY.source}))apps/server/src/(?:cli|orchestration-v2|provider|textGeneration)/.*\\.[cm]?[jt]s$`,
    "u",
  ),
  run(tree) {
    const list = tree.read(LIST);
    if (list === undefined) return [];
    const records = RECORDS.map((name) => block(list, name));
    const folders = block(list, "PROVIDER_SPAWN_SCAN_DIRECTORIES");
    const pattern = /\/((?:[^/\\\n]|\\.)+)\/[a-z]*;/u.exec(
      block(list, "PROCESS_SPAWN_PATTERN") ?? "",
    );
    const directories = [...(folders ?? "").matchAll(/["']([^"'\n]+)["']/gu)].map(
      (match) => `${ROOT}${match[1]}/`,
    );
    if (records.includes(undefined) || directories.length === 0 || pattern === null) {
      const message =
        "The provider spawn list no longer has the shape this check reads, so nothing is checked. Update scripts/studio-guardrails/invariants/provider-spawn-sites-listed.mjs with it.";
      return [{ file: LIST, line: 1, message }];
    }
    const spawns = new RegExp(pattern[1], "u");
    const listed = new Set(
      records.flatMap((text) =>
        [...text.matchAll(/^ {2}["']([^"'\n]+)["']:/gmu)].map((match) => match[1]),
      ),
    );
    const files = tree.files.filter(
      (file) =>
        directories.some((directory) => file.startsWith(directory)) &&
        /\.[cm]?[jt]s$/u.test(file) &&
        !TEST_ONLY.test(file),
    );
    tree.prefetch?.(files);
    const findings = [];
    const spawning = new Set();
    for (const file of files) {
      const text = tree.read(file) ?? "";
      if (!spawns.test(text)) continue;
      const name = file.slice(ROOT.length);
      spawning.add(name);
      if (listed.has(name)) continue;
      // The list is what has to change, so the finding sits there and
      // `inputs` names the file that brought it.
      findings.push({
        file: LIST,
        line: lineOf(list, list.indexOf(`export const ${RECORDS[1]}`)),
        inputs: [file],
        message: `${name} starts a process but is not in this list. Add it to PROVIDER_PROCESS_SPAWN_SITES when it runs an agent, or to NON_AGENT_PROVIDER_SPAWNS when it does not.`,
      });
    }
    for (const name of listed) {
      if (spawning.has(name)) continue;
      findings.push({
        file: LIST,
        line: lineOf(list, list.indexOf(`${name}`)),
        message: `${name} is listed as a spawn site but starts no process. Remove its entry, or correct the path when the file moved.`,
      });
    }
    return findings;
  },
};

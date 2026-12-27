import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const RUNNER = join(HERE, "run-tests.sh");
const WEIGHTS = JSON.parse(readFileSync(join(HERE, "shardWeights.json"), "utf8"));

function runList(args, outDir) {
  const stdout = execFileSync("bash", [RUNNER, "--out", outDir, "--list", ...args], {
    cwd: HERE,
    encoding: "utf8",
  });
  return {
    stdout: stdout.trim().split("\n").filter(Boolean),
    tests: readFileSync(join(outDir, "tests.txt"), "utf8").trim().split("\n").filter(Boolean),
    all: readFileSync(join(outDir, "tests-all.txt"), "utf8").trim().split("\n").filter(Boolean),
  };
}

test("3-way weighted sharding partitions every fleet test exactly once, longest-first", () => {
  const work = mkdtempSync(join(tmpdir(), "fleet-shard-test-"));
  try {
    const shards = [1, 2, 3].map((i) => runList(["--shard", `${i}/3`], join(work, `s${i}`)));

    // Every shard sees the exact same sorted full list, including this test file itself.
    for (const shard of shards) {
      assert.deepEqual(shard.all, shards[0].all);
      assert.deepEqual(shard.stdout, shard.tests);
      assert.ok(shard.tests.length > 0, "each shard must receive tests");
    }
    assert.ok(shards[0].all.includes("test-run-tests-shard.mjs"));

    // Disjoint complete partition: union == all, no duplicates.
    const combined = shards.flatMap((s) => s.tests);
    assert.equal(new Set(combined).size, combined.length, "no test may run in more than one shard");
    assert.deepEqual([...combined].sort(), shards[0].all);

    // Within each shard, tests are ordered longest-first by shardWeights.json (default 30s).
    const weightOf = (name) => (typeof WEIGHTS[name] === "number" ? WEIGHTS[name] : 30);
    const shardTotals = shards.map((shard) => {
      for (let idx = 1; idx < shard.tests.length; idx++) {
        const prev = weightOf(shard.tests[idx - 1]);
        const curr = weightOf(shard.tests[idx]);
        assert.ok(
          prev >= curr,
          `shard order must be non-increasing: ${shard.tests[idx - 1]}(${prev}) before ${shard.tests[idx]}(${curr})`,
        );
      }
      return shard.tests.reduce((sum, name) => sum + weightOf(name), 0);
    });

    // Greedy longest-first bin packing balances the 3 shards tightly.
    const spread = Math.max(...shardTotals) - Math.min(...shardTotals);
    assert.ok(spread <= 30, `expected balanced shard weights, got ${JSON.stringify(shardTotals)}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("--shard 1/1 lists every fleet test without dropping any", () => {
  const work = mkdtempSync(join(tmpdir(), "fleet-shard-single-"));
  try {
    const single = runList(["--shard", "1/1"], work);
    assert.deepEqual([...single.tests].sort(), single.all);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("--shard honors --history overrides ahead of shardWeights.json", () => {
  const work = mkdtempSync(join(tmpdir(), "fleet-shard-history-"));
  try {
    const hist = join(work, "hist");
    const out = join(work, "out");
    execFileSync("mkdir", ["-p", hist]);
    writeFileSync(join(hist, "test-run-tests-shard.mjs.secs"), "9999\n");
    const shard1 = runList(["--shard", "1/3", "--history", hist], out);
    assert.equal(shard1.tests[0], "test-run-tests-shard.mjs");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("invalid --shard arguments exit with code 2", () => {
  for (const bad of ["0/3", "4/3", "1/0", "1/7", "abc", "1/"]) {
    const res = spawnSync("bash", [RUNNER, "--shard", bad, "--list"], {
      cwd: HERE,
      encoding: "utf8",
    });
    assert.equal(res.status, 2, `expected exit 2 for --shard ${bad}, got ${res.status}`);
  }
});

// Burst statistics and the summary of typing-latency.mjs. Metric definitions: typingProbe.mjs.
import { median, pairedDelta, percentile } from "./lib.mjs";

export const stat = (values) => ({
  p50: percentile(values, 50),
  p90: percentile(values, 90),
  p95: percentile(values, 95),
  p99: percentile(values, 99),
  max: values.length ? Math.max(...values) : null,
  n: values.length,
});
export const rounded = (values) => values.map((value) => Math.round(value * 10) / 10);

/** Renders per key from a render-audit burst, by region and by component. */
export function renderCounts(audit, keys) {
  const renders = Object.fromEntries(
    Object.entries(audit.renders).map(([region, count]) => [region, count / keys]),
  );
  return {
    renders_per_key: renders,
    renders_total_per_key: Object.values(renders).reduce((sum, value) => sum + value, 0),
    top_renders: Object.entries(audit.names)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .map(([name, count]) => `${name} ${Math.round((count / keys) * 10) / 10}`),
  };
}

// Render counts come from the scenario's audit burst; null when it did not run.
const rendersIn = (region) => (burst) =>
  burst.renders_per_key ? (burst.renders_per_key[region] ?? 0) : null;
export const BURST_METRICS = [
  ["key_p50_ms", (burst) => burst.key.p50],
  ["key_p90_ms", (burst) => burst.key.p90],
  ["key_p95_ms", (burst) => burst.key.p95],
  ["key_max_ms", (burst) => burst.key.max],
  ["key_wait_p50_ms", (burst) => burst.wait.p50],
  ["key_wait_p95_ms", (burst) => burst.wait.p95],
  ["key_work_p50_ms", (burst) => burst.work.p50],
  ["key_work_p95_ms", (burst) => burst.work.p95],
  ["key_frame_p50_ms", (burst) => burst.frame.p50],
  ["key_render_p50_ms", (burst) => burst.render.p50],
  ["key_lost", (burst) => burst.lost],
  ["key_inp_p50_ms", (burst) => burst.inp.p50],
  ["key_inp_p95_ms", (burst) => burst.inp.p95],
  ["key_inp_share", (burst) => burst.inp_share],
  ["busy_share", (burst) => burst.busy_share],
  ["blocked_ms_per_s", (burst) => burst.blocked_ms_per_s],
  ["longest_task_ms", (burst) => burst.longest_task_ms],
  ["commits_per_key", (burst) => burst.commits_per_key],
  ["renders_per_key", (burst) => burst.renders_total_per_key ?? null],
  ["renders_composer_per_key", rendersIn("composer")],
  ["renders_timeline_per_key", rendersIn("timeline")],
  ["renders_sidebar_per_key", rendersIn("sidebar")],
  ["renders_chat_per_key", rendersIn("chat")],
  ["renders_app_per_key", rendersIn("app")],
];

export function summarize(rows, builds) {
  const names = [...new Set(rows.flatMap((row) => Object.keys(row.bursts)))];
  const samples = [...new Set(rows.map((row) => row.sample))].sort((a, b) => a - b);
  const of = (build) => rows.filter((row) => row.build === build && !row.error);
  const summary = { builds: {}, deltas: {}, speedup: {} };
  for (const { name } of builds) {
    const entry = {
      samples: of(name).length,
      errors: rows.filter((row) => row.build === name && row.error).length,
    };
    for (const burstName of names) {
      const bursts = of(name)
        .map((row) => row.bursts[burstName])
        .filter(Boolean);
      const pooled = stat(bursts.flatMap((burst) => burst.raw));
      entry[burstName] = {
        // Every key of every sample: the tail is what the person remembers.
        pooled_key_p50_ms: pooled.p50,
        pooled_key_p95_ms: pooled.p95,
        pooled_key_p99_ms: pooled.p99,
        pooled_key_max_ms: pooled.max,
        keys: pooled.n,
        ...Object.fromEntries(
          BURST_METRICS.map(([metric, pick]) => [metric, median(bursts.map(pick))]),
        ),
      };
    }
    // Every send of every sample, by case and CPU rate.
    for (const kind of ["idle", "running"]) {
      const all = of(name).flatMap((row) => row.submit?.[kind] ?? []);
      for (const rate of new Set(all.map((item) => item.rate ?? 1))) {
        const list = all.filter((item) => (item.rate ?? 1) === rate);
        const values = (key) => list.map((item) => item[key]).filter((value) => value !== null);
        entry[`submit_${kind}@${rate}x`] = {
          sends: list.length,
          clear_ms: median(values("clear_ms")),
          shown_ms: median(values("shown_ms")),
          enter_frame_ms: median(values("enter_frame_ms")),
          clear_raw: rounded(values("clear_ms")),
          shown_raw: rounded(values("shown_ms")),
          shown_missing: list.filter((item) => item.shown_ms === null).length,
          shown_hidden: list.filter((item) => item.shown_hidden).length,
          blocked: [...new Set(list.map((item) => item.blocked).filter(Boolean))],
          where: [...new Set(list.map((item) => item.where))],
        };
      }
    }
    const stored = of(name)
      .map((row) => row.stored)
      .filter(Boolean);
    if (stored.length > 0)
      entry.stored = {
        drafts_seeded: median(stored.map((item) => item.drafts_seeded)),
        drafts_kept: median(stored.map((item) => item.drafts_kept)),
        edit_log_entries: median(stored.map((item) => item.edit_log_entries)),
        draft_bytes: median(stored.map((item) => item.draft_bytes)),
      };
    summary.builds[name] = entry;
  }
  const [base, ...others] = builds.map((build) => build.name);
  for (const other of others) {
    summary.deltas[other] = {};
    summary.speedup[other] = {};
    for (const burstName of names) {
      // Pairs only samples without an error, as in the per-build figures above.
      const pick = (build, read) =>
        samples.map((sample) => {
          const burst = of(build).find((row) => row.sample === sample)?.bursts[burstName];
          return burst ? read(burst) : undefined;
        });
      summary.deltas[other][burstName] = Object.fromEntries(
        BURST_METRICS.slice(0, 4).map(([metric, read]) => [
          metric,
          pairedDelta(pick(base, read), pick(other, read)),
        ]),
      );
      const before = summary.builds[base][burstName];
      const after = summary.builds[other][burstName];
      const ratio = (key) =>
        before?.[key] > 0 && after?.[key] > 0
          ? Math.round((before[key] / after[key]) * 100) / 100
          : null;
      // Times faster than the first build (2 = half the latency).
      summary.speedup[other][burstName] = {
        pooled_key_p50: ratio("pooled_key_p50_ms"),
        pooled_key_p95: ratio("pooled_key_p95_ms"),
        key_p50: ratio("key_p50_ms"),
        key_p95: ratio("key_p95_ms"),
      };
    }
  }
  return summary;
}

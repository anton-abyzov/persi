// Keeps the newest attempt of every job's downloaded result, for PR Gate in checks.yml.
//
//   node scripts/release/newest-attempts.mjs DIR...
//
// "Re-run failed jobs" leaves the first attempt's artifacts in the run. Under one name, the
// download action takes the highest artifact id, which is not always the newest upload, so the
// gate could judge a job by the attempt that failed. Each upload is therefore named
// `<job>-attempt-<n>`; in each DIR this renames the highest n to `<job>` and removes the others.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

/** Maps each job to its newest attempt and the older ones; an unexpected name throws. */
export function newestAttempts(names) {
  const jobs = new Map();
  for (const name of names) {
    const match = /^(.+)-attempt-([1-9][0-9]*)$/.exec(name);
    if (match === null) throw new Error(`${name} does not name its attempt`);
    const [, job, attempt] = match;
    jobs.set(job, [...(jobs.get(job) ?? []), Number(attempt)]);
  }
  return new Map(
    [...jobs].map(([job, attempts]) => {
      const [newest, ...older] = attempts.toSorted((a, b) => b - a);
      return [job, { newest, older }];
    }),
  );
}

export function keepNewestAttempts(dir) {
  const jobs = newestAttempts(NodeFS.readdirSync(dir));
  if (jobs.size === 0) throw new Error(`no job results under ${dir}`);
  for (const [job, { newest, older }] of jobs) {
    for (const attempt of older)
      NodeFS.rmSync(NodePath.join(dir, `${job}-attempt-${attempt}`), { recursive: true });
    NodeFS.renameSync(NodePath.join(dir, `${job}-attempt-${newest}`), NodePath.join(dir, job));
  }
  return jobs;
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  const dirs = process.argv.slice(2);
  if (dirs.length === 0) throw new Error("newest-attempts needs at least one DIR");
  for (const dir of dirs)
    for (const [job, { newest, older }] of keepNewestAttempts(dir))
      if (older.length > 0) console.log(`${job}: attempt ${newest}, not ${older.join(", ")}`);
}

// The CI budget watcher (T-341 part C, P7). Two commands, both read-only:
//
//   node tools/dev/ci-budget.mjs run --repo o/r --run-id 1 --attempt 1 --profile integration \
//        --raised none [--summary "$GITHUB_STEP_SUMMARY"]
//   node tools/dev/ci-budget.mjs quota --days 30 [--repo o/r]
//
// `run` is the last job of test.yml: it sums the billed minutes of this run's attempt per
// operating system in Linux-equivalent minutes, names outliers and warns above the profile's
// budget. It never turns a run red. `quota` counts how often a manual run of the integration
// profile was raised to full, from the `raised_reason=` line the plan job writes as a notice.
// The billing rules come from ci-minutes.mjs, so both tools count the same way.

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { billedMinutes, jobKey, MULTIPLIER, osOf, withoutCarriedOver } from "./ci-minutes.mjs";

/** L-min one run may cost before the watcher warns (plan of T-341, §7.3; a starting value). */
export const BUDGET = { integration: 200, full: 900 };
/**
 * Outliers. Matrix legs are balanced by tests/playwright/durations.json: across the last twelve
 * green full runs, pooled, no leg took more than 1.43 times the median of its matrix (macOS 10 → 13,
 * Windows 7 → 10, Linux 9 → 12 minutes). A leg at 1.5 times the median and at least five minutes
 * above it has stalled or queued rather than tested more -- the 15-minute macOS aborts of T-321
 * sit at 1.5 against a median of 10. Any job of 25 minutes or more is one too: the longest
 * regular job, Core on windows-2025, took 18 at most.
 */
export const OUTLIER = { factor: 1.5, margin: 5, minutes: 25 };
/** The reasons the plan job writes; `none` is a run that was not raised. */
export const RAISED_REASONS = ["none", "native-paths", "base-rules", "no-base", "failed"];
const SHORT = { linux: "lin", windows: "win", macos: "mac" };

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** The jobs of one run that ran, with their billed minutes and L-min. */
export function billed(jobs) {
  const seen = new Set();
  const rows = [];
  for (const job of jobs) {
    if (job.id !== undefined && seen.has(job.id)) continue;
    seen.add(job.id);
    const minutes = billedMinutes(job);
    if (minutes === null) continue;
    const os = osOf(job.labels);
    rows.push({
      name: job.name,
      key: jobKey(job.name),
      os,
      minutes,
      lmin: minutes * MULTIPLIER[os],
    });
  }
  return rows;
}

/** The rows that stand out, each with the reason. */
export function outliers(rows) {
  const legs = new Map();
  for (const row of rows) {
    if (row.key !== row.name) legs.set(row.key, [...(legs.get(row.key) ?? []), row.minutes]);
  }
  const found = [];
  for (const row of rows) {
    if (row.minutes >= OUTLIER.minutes) {
      found.push({ ...row, reason: `${row.minutes} min, the limit is ${OUTLIER.minutes}` });
      continue;
    }
    const siblings = legs.get(row.key);
    if (!siblings || siblings.length < 3) continue;
    const middle = median(siblings);
    if (row.minutes >= OUTLIER.factor * middle && row.minutes >= middle + OUTLIER.margin) {
      found.push({ ...row, reason: `${row.minutes} min against a median of ${middle}` });
    }
  }
  return found;
}

/** The report of one run: the summary lines and the annotations. */
export function reportRun(jobs, { profile, raised }) {
  const rows = billed(jobs);
  const perOs = { linux: 0, windows: 0, macos: 0 };
  for (const row of rows) perOs[row.os] += row.lmin;
  const total = rows.reduce((sum, row) => sum + row.lmin, 0);
  const reason = RAISED_REASONS.includes(raised) ? raised : "none";
  const systems = Object.entries(perOs)
    .map(([os, lmin]) => `${SHORT[os]} ${lmin}`)
    .join(" / ");
  const line = `CI cost: ${total} L-min (${systems}), profile ${profile}, raised ${reason}`;
  const annotations = [`::notice::${line}`];
  const budget = BUDGET[profile];
  if (budget !== undefined && total > budget) {
    annotations.push(
      `::warning::the run cost ${total} L-min, above the ${profile} budget of ${budget}`,
    );
  }
  const marked = outliers(rows);
  for (const row of marked) annotations.push(`::warning::outlier ${row.name}: ${row.reason}`);
  const summary = [
    `### ${line}`,
    "",
    "| Job | OS | Minutes | L-min |",
    "|---|---|---|---|",
    ...[...rows]
      .sort((a, b) => b.lmin - a.lmin)
      .map((row) => {
        const flag = marked.some((other) => other.name === row.name) ? " (outlier)" : "";
        return `| ${row.name}${flag} | ${row.os} | ${row.minutes} | ${row.lmin} |`;
      }),
    "",
    "The watcher's own job is still running and is not counted.",
  ];
  return {
    total,
    perOs,
    reason,
    line,
    annotations,
    summary: `${summary.join("\n")}\n`,
    outliers: marked,
  };
}

/**
 * The raise reason of one run from its plan job's annotations, or null when the plan never
 * decided a manual integration run (a full or called run, a pull request, a run before part C).
 * Runs of part B carry only the notice about native paths and the raise warnings.
 */
export function raisedReason(messages) {
  for (const message of messages) {
    const match = /raised_reason=([a-z-]+)/.exec(message);
    if (match) return match[1];
  }
  if (messages.some((message) => message.includes("profile raised to full by native paths"))) {
    return "native-paths";
  }
  if (messages.some((message) => /no integration base|base has no profile rules/.test(message))) {
    return "no-base";
  }
  if (messages.some((message) => /raised to full|running the full matrix/.test(message))) {
    return "base-rules";
  }
  return null;
}

/** The quota over many runs: entries are { run, reason } with reason null for runs not counted. */
export function quota(entries) {
  const counted = entries.filter((entry) => entry.reason !== null);
  const byReason = Object.fromEntries(RAISED_REASONS.map((reason) => [reason, 0]));
  for (const entry of counted) byReason[entry.reason] = (byReason[entry.reason] ?? 0) + 1;
  const raised = counted.length - byReason.none;
  const share = counted.length ? Math.round((100 * raised) / counted.length) : 0;
  return { runs: counted.length, raised, share, byReason };
}

function token() {
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  try {
    return execFileSync("gh", ["auth", "token"], { stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
  } catch {
    return "";
  }
}

/**
 * One API answer. The job's token holds no permission (test.yml is called with contents: read
 * only), so a refused answer is tried once more without it: the repository is public.
 */
export async function api(path, { secret = token(), fetcher = fetch } = {}) {
  const url = `https://api.github.com/${path}`;
  const headers = { Accept: "application/vnd.github+json", "User-Agent": "quiltor-ci-budget" };
  let response = await fetcher(url, {
    headers: secret ? { ...headers, Authorization: `Bearer ${secret}` } : headers,
  });
  if (secret && (response.status === 401 || response.status === 403)) {
    response = await fetcher(url, { headers });
  }
  if (!response.ok) throw new Error(`GET ${path}: HTTP ${response.status}`);
  return response.json();
}

async function pages(path, key, get) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const batch = await get(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    items.push(...batch[key]);
    if (batch[key].length < 100) return items;
  }
}

/** The jobs of one attempt in the shape billedMinutes reads. */
export async function attemptJobs(repo, runId, attempt, get = api) {
  const jobs = await pages(
    `repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs`,
    "jobs",
    get,
  );
  return jobs.map((job) => ({
    id: job.id,
    name: job.name,
    labels: job.labels,
    conclusion: job.conclusion,
    started: job.started_at,
    completed: job.completed_at,
  }));
}

/**
 * The jobs this attempt ran itself. A rerun's listing repeats the jobs it carried over from
 * earlier attempts (F-341-11); withoutCarriedOver keeps each at the attempt that ran it.
 */
export async function ownJobs(repo, runId, attempt, get = api) {
  const all = [];
  for (let earlier = 1; earlier <= Number(attempt); earlier += 1) {
    const jobs = await attemptJobs(repo, runId, earlier, get);
    all.push(...jobs.map((job) => ({ ...job, run: runId, attempt: earlier })));
  }
  return withoutCarriedOver(all).filter((job) => job.attempt === Number(attempt));
}

/** The quota entries of the manual Test runs in the last `days` days. */
export async function quotaEntries(repo, days, get = api) {
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const runs = await pages(
    `repos/${repo}/actions/workflows/test.yml/runs?event=workflow_dispatch&created=>=${since}`,
    "workflow_runs",
    get,
  );
  const entries = [];
  for (const run of runs) {
    const jobs = await attemptJobs(repo, run.id, 1, get);
    const plan = jobs.find((job) => job.name === "Plan the matrix");
    if (!plan) continue;
    const notes = await get(`repos/${repo}/check-runs/${plan.id}/annotations?per_page=100`);
    entries.push({ run: run.id, reason: raisedReason(notes.map((note) => note.message ?? "")) });
  }
  return entries;
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: "string" },
      "run-id": { type: "string" },
      attempt: { type: "string", default: "1" },
      profile: { type: "string", default: "integration" },
      raised: { type: "string", default: "none" },
      summary: { type: "string" },
      days: { type: "string", default: "30" },
    },
  });
  const repo =
    values.repo ??
    execFileSync("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"])
      .toString()
      .trim();
  if (positionals[0] === "run") {
    const jobs = await ownJobs(repo, values["run-id"], values.attempt);
    const report = reportRun(jobs, { profile: values.profile, raised: values.raised });
    process.stdout.write(`${report.annotations.join("\n")}\n`);
    if (values.summary) appendFileSync(values.summary, report.summary);
    return;
  }
  if (positionals[0] === "quota") {
    const result = quota(await quotaEntries(repo, Number(values.days)));
    const reasons = Object.entries(result.byReason)
      .map(([reason, count]) => `${reason} ${count}`)
      .join(", ");
    process.stdout.write(
      `Raised to full: ${result.raised} of ${result.runs} manual integration runs (${result.share} %) in ${values.days} days; ${reasons}\n`,
    );
    return;
  }
  throw new Error("usage: ci-budget.mjs run|quota (see the head of the file)");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}

import assert from "node:assert/strict";
import test from "node:test";
import {
  api,
  attemptJobs,
  BUDGET,
  outliers,
  quota,
  quotaEntries,
  raisedReason,
  reportRun,
  billed,
  ownJobs,
} from "./ci-budget.mjs";

/*
 * ci-budget.mjs against fixed API answers: no network. Under test are the sum per operating
 * system, the budget warning, the outlier rule and the quota of raised runs.
 */

const at = (minute) => `2026-11-01T10:${String(minute).padStart(2, "0")}:00Z`;
const job = (name, labels, minutes, extra = {}) => ({
  name,
  labels,
  conclusion: "success",
  started: at(0),
  completed: at(minutes),
  ...extra,
});
const slots = (os, count, minutes) =>
  Array.from({ length: count }, (_, index) =>
    job(`Browser on ${os} / slot ${index + 1} of ${count}`, [os], minutes[index] ?? minutes.at(-1)),
  );

test("the run line sums L-min per operating system", () => {
  const jobs = [
    job("backend", ["ubuntu-24.04"], 5),
    job("Core on windows-2025", ["windows-2025"], 16),
    job("Core on macos-15", ["macos-15"], 7),
    job("skipped one", ["ubuntu-24.04"], 9, { conclusion: "skipped" }),
    job("still running", ["ubuntu-24.04"], 0, { completed: null }),
  ];
  const report = reportRun(jobs, { profile: "full", raised: "native-paths" });
  assert.equal(report.total, 5 + 32 + 70);
  assert.deepEqual(report.perOs, { linux: 5, windows: 32, macos: 70 });
  assert.equal(
    report.line,
    "CI cost: 107 L-min (lin 5 / win 32 / mac 70), profile full, raised native-paths",
  );
  assert.equal(report.annotations[0], `::notice::${report.line}`);
  assert.equal(report.annotations.length, 1);
});

test("a run above its profile's budget gets a warning, never more", () => {
  const jobs = [job("Core on macos-15", ["macos-15"], 21)];
  const report = reportRun(jobs, { profile: "integration", raised: "none" });
  assert.equal(report.total, 210);
  assert.ok(report.total > BUDGET.integration);
  assert.match(
    report.annotations[1],
    /^::warning::the run cost 210 L-min, above the integration budget of 200$/,
  );
  assert.ok(!report.annotations.some((line) => line.startsWith("::error::")));
  const full = reportRun(jobs, { profile: "full", raised: "none" });
  assert.equal(full.annotations.length, 1);
});

test("an unknown raise reason is reported as none", () => {
  assert.equal(reportRun([], { profile: "full", raised: "$(whoami)" }).reason, "none");
});

test("a stalled matrix leg is an outlier, a balanced one is not", () => {
  const balanced = billed(slots("macos-15", 3, [10, 12, 13]));
  assert.deepEqual(outliers(balanced), []);
  const stalled = billed(slots("macos-15", 3, [10, 10, 15]));
  assert.deepEqual(
    outliers(stalled).map((row) => [row.name, row.reason]),
    [["Browser on macos-15 / slot 3 of 3", "15 min against a median of 10"]],
  );
  // 1.5 times a short median is not enough without the margin of five minutes.
  assert.deepEqual(outliers(billed(slots("ubuntu-24.04", 3, [2, 2, 3]))), []);
  // Two legs are too few for a median.
  assert.deepEqual(outliers(billed(slots("macos-15", 2, [5, 15]))), []);
});

test("any job of 25 minutes or more is an outlier", () => {
  const rows = billed([job("Core on windows-2025", ["windows-2025"], 25)]);
  assert.deepEqual(
    outliers(rows).map((row) => row.reason),
    ["25 min, the limit is 25"],
  );
  assert.deepEqual(outliers(billed([job("Core on windows-2025", ["windows-2025"], 24)])), []);
  const report = reportRun([job("Core on windows-2025", ["windows-2025"], 25)], {
    profile: "full",
    raised: "none",
  });
  assert.match(report.summary, /Core on windows-2025 \(outlier\)/);
});

test("the raise reason comes from the plan's notice, older runs from part B's lines", () => {
  assert.equal(raisedReason(["Base: int/v3.27.0", "raised_reason=none"]), "none");
  assert.equal(raisedReason(["raised_reason=native-paths"]), "native-paths");
  assert.equal(
    raisedReason(["profile raised to full by native paths: src/quiltor/desktop.py"]),
    "native-paths",
  );
  assert.equal(raisedReason(["no integration base found, raised to full"]), "no-base");
  assert.equal(
    raisedReason(["the base's profile rules failed, running the full matrix"]),
    "base-rules",
  );
  assert.equal(raisedReason(["Profile: integration, no native change since the base"]), null);
  assert.equal(raisedReason([]), null);
});

test("the quota counts decided runs only", () => {
  const result = quota([
    { run: 1, reason: "none" },
    { run: 2, reason: "native-paths" },
    { run: 3, reason: null },
    { run: 4, reason: "none" },
    { run: 5, reason: "no-base" },
  ]);
  assert.equal(result.runs, 4);
  assert.equal(result.raised, 2);
  assert.equal(result.share, 50);
  assert.equal(result.byReason["native-paths"], 1);
  assert.equal(quota([]).share, 0);
});

test("a refused token is tried once more without it", async () => {
  const calls = [];
  const fetcher = async (_url, { headers }) => {
    calls.push(Boolean(headers.Authorization));
    return headers.Authorization
      ? { ok: false, status: 403 }
      : { ok: true, status: 200, json: async () => ({ fine: true }) };
  };
  assert.deepEqual(await api("x", { secret: "t", fetcher }), { fine: true });
  assert.deepEqual(calls, [true, false]);
  await assert.rejects(
    api("x", { secret: "", fetcher: async () => ({ ok: false, status: 500 }) }),
    /HTTP 500/,
  );
});

test("the attempt's jobs are read page by page and the quota from the plan's annotations", async () => {
  const answers = new Map([
    ["repos/o/r/actions/workflows/test.yml/runs", { workflow_runs: [{ id: 7 }, { id: 8 }] }],
    [
      "repos/o/r/actions/runs/7/attempts/1/jobs",
      {
        jobs: [
          {
            id: 70,
            name: "Plan the matrix",
            labels: ["ubuntu-24.04"],
            started_at: at(0),
            completed_at: at(1),
          },
        ],
      },
    ],
    [
      "repos/o/r/actions/runs/8/attempts/1/jobs",
      { jobs: [{ id: 80, name: "backend", labels: [] }] },
    ],
    ["repos/o/r/check-runs/70/annotations", [{ message: "raised_reason=native-paths" }]],
  ]);
  const get = async (path) => answers.get(path.split("?")[0]);
  const jobs = await attemptJobs("o/r", "7", 1, get);
  assert.equal(jobs[0].started, at(0));
  const entries = await quotaEntries("o/r", 30, get);
  assert.deepEqual(entries, [{ run: 7, reason: "native-paths" }]);
});

test("a rerun counts only the jobs it ran itself", async () => {
  const plan = {
    id: 1,
    name: "Plan the matrix",
    labels: [],
    started_at: at(0),
    completed_at: at(1),
  };
  const slot = { id: 2, name: "Browser on macos-15 / slot 1 of 3", labels: ["macos-15"] };
  const answers = {
    1: [plan, { ...slot, conclusion: "failure", started_at: at(1), completed_at: at(15) }],
    2: [plan, { ...slot, id: 3, started_at: at(20), completed_at: at(30) }],
  };
  const get = async (path) => ({ jobs: answers[/attempts\/(\d+)/.exec(path)[1]] });
  const jobs = await ownJobs("o/r", "9", 2, get);
  assert.deepEqual(
    jobs.map((job) => job.name),
    ["Browser on macos-15 / slot 1 of 3"],
  );
  assert.equal(reportRun(jobs, { profile: "full", raised: "none" }).total, 100);
});

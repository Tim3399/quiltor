import assert from "node:assert/strict";
import test from "node:test";

import { describeFailure, formatResults, pyrightJobs, runChild } from "./run-pyright.mjs";

test("a child killed by a signal reports the signal, not a bare FAILED", async () => {
  // Killed from outside, as the OOM killer does; a self-kill on Windows looks like exit code 1.
  const result = await runChild(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    onSpawn: (child) => child.kill("SIGKILL"),
  });
  assert.equal(result.code, null);
  assert.equal(result.signal, "SIGKILL");
  const { lines, failed } = formatResults([{ platform: "Windows", ...result }]);
  assert.deepEqual(failed, ["Windows"]);
  assert.match(
    lines[0],
    /^pyright Windows: FAILED \(killed by SIGKILL, possibly the OOM killer, no output\)$/,
  );
});

test("a non-zero exit reports its code and keeps the output", async () => {
  const result = await runChild(process.execPath, [
    "-e",
    "console.log('1 error'); process.exit(3)",
  ]);
  const { lines } = formatResults([{ platform: "Linux", ...result }]);
  assert.equal(lines[0], "pyright Linux: FAILED (exit code 3)");
  assert.equal(lines[1], "1 error");
});

test("an empty failing run says that it printed nothing", () => {
  assert.equal(describeFailure({ code: 1, signal: null, output: "" }), "exit code 1, no output");
});

test("a green run prints ok and nothing else", () => {
  const { lines, failed } = formatResults([
    { platform: "Darwin", code: 0, signal: null, output: "0 errors\n" },
  ]);
  assert.deepEqual(lines, ["pyright Darwin: ok"]);
  assert.deepEqual(failed, []);
});

test("every FAILED line names a reason", () => {
  for (const result of [
    { code: 1, signal: null, output: "" },
    { code: null, signal: "SIGTERM", output: "partial" },
    { code: null, signal: null, error: new Error("spawn ENOENT"), output: "" },
  ]) {
    const { lines } = formatResults([{ platform: "Windows", ...result }]);
    assert.match(lines[0], /^pyright Windows: FAILED \(.+\)$/);
  }
});

test("under a cgroup memory limit the platforms run one after another", () => {
  assert.equal(pyrightJobs("4294967296\n"), 1);
  assert.equal(pyrightJobs("max\n"), 3);
  assert.equal(pyrightJobs(null), 3);
});

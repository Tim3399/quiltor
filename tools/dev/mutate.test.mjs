import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/*
 * mutate.mjs end to end: a scratch file is mutated, a command runs, the verdict comes back.
 * The point under test is that the command after -- receives its arguments unchanged --
 * a shell in between once turned `bash -c "exit 1"` into a command that passed -- and that
 * only a command that is green without the change and red with it counts (T-520).
 */

const MUTATE = fileURLToPath(new URL("./mutate.mjs", import.meta.url));
const WINDOWS = process.platform === "win32";

// The arguments a shell would mangle: spaces, quotes, backslashes before a quote and at the
// end, cmd metacharacters, a variable reference, an empty argument.
const AWKWARD = [
  "a b",
  'say "hi"',
  'back\\"slash',
  "trailing\\",
  "C:\\dir with space\\",
  "x&y|z<w>v",
  "^caret (paren) !bang! `tick` ;semi, comma",
  "%OS%",
  "$HOME",
  "",
];

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "mutate-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, "target.txt");
  writeFileSync(target, "before\n");
  const argv = join(dir, "argv.mjs");
  // Prints the arguments it received as one JSON line, then exits with $EXIT_CODE.
  writeFileSync(
    argv,
    "console.log('ARGV ' + JSON.stringify(process.argv.slice(2)));\n" +
      "process.exit(Number(process.env.EXIT_CODE ?? 0));\n",
  );
  // What a test does: green as long as the file holds "before", and it says why it is red.
  const probe = join(dir, "probe.mjs");
  writeFileSync(
    probe,
    "import { readFileSync } from 'node:fs';\n" +
      `const text = readFileSync(${JSON.stringify(target)}, 'utf8').trim();\n` +
      "console.log('SAW ' + text);\n" +
      "if (text !== 'before') { console.error('REASON ' + text); process.exit(1); }\n",
  );
  return { dir, target, argv, probe };
}

function mutate(target, command, env = {}, options = []) {
  const run = spawnSync(
    process.execPath,
    [MUTATE, target, "--from", "before", "--to", "after", ...options, "--", ...command],
    { encoding: "utf8", env: { ...process.env, ...env } },
  );
  const line = run.stdout.split(/\r?\n/).find((l) => l.startsWith("ARGV "));
  return { ...run, received: line ? JSON.parse(line.slice(5)) : undefined };
}

test("arguments reach a program unchanged", (t) => {
  const { target, argv } = scratch(t);
  const run = mutate(target, ["node", argv, ...AWKWARD]);
  assert.deepEqual(run.received, AWKWARD, run.stdout + run.stderr);
  assert.equal(readFileSync(target, "utf8"), "before\n", "the file must be restored");
});

test("green without the change and red with it is a bite, and the reason stands beside it", (t) => {
  const { target, probe } = scratch(t);
  const run = mutate(target, ["node", probe]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /SAW before[\s\S]*SAW after/, "both runs, in this order");
  // On stdout, although the command wrote it to stderr: the two can end up far apart in a log.
  assert.match(
    run.stdout,
    /the end of the red run\n[\s\S]*REASON after[\s\S]*\(code 1\) -- the test bites\./,
  );
  assert.equal(readFileSync(target, "utf8"), "before\n", "the file must be restored");
});

test("only the end of a long red run is repeated", (t) => {
  const { dir, target } = scratch(t);
  const long = join(dir, "long.mjs");
  writeFileSync(
    long,
    "import { readFileSync } from 'node:fs';\n" +
      `if (readFileSync(${JSON.stringify(target)}, 'utf8') !== 'before\\n') {\n` +
      "  for (let n = 1; n <= 500; n += 1) console.log('line ' + n);\n" +
      "  process.exitCode = 1;\n}\n",
  );
  const run = mutate(target, ["node", long]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const [live, end] = run.stdout.split("the end of the red run");
  assert.match(live, /line 1\r?\n[\s\S]*line 500/);
  assert.match(end, /line 471\n[\s\S]*line 500/);
  assert.doesNotMatch(end, /line 470\n/);
});

test("a command that is red without the change is no bite, and the file stays untouched", (t) => {
  const { target, argv } = scratch(t);
  const before = statSync(target, { bigint: true }).mtimeNs;
  for (const code of ["1", "2"]) {
    const run = mutate(target, ["node", argv], { EXIT_CODE: code });
    assert.equal(run.status, 5, run.stdout + run.stderr);
    assert.match(run.stdout, new RegExp(`already fails without the change \\(code ${code}\\)`));
    assert.doesNotMatch(run.stdout, /bites|restored/);
    assert.equal(run.stdout.match(/ARGV/g).length, 1, "there is no second run");
  }
  assert.equal(statSync(target, { bigint: true }).mtimeNs, before);
});

test("--no-baseline runs once and says that the green run is missing", (t) => {
  const { target, argv, probe } = scratch(t);
  const run = mutate(target, ["node", probe], {}, ["--no-baseline"]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.doesNotMatch(run.stdout, /SAW before|the test bites/);
  assert.match(run.stdout, /The command failed \(code 1\)\. INCOMPLETE: --no-baseline/);
  assert.equal(readFileSync(target, "utf8"), "before\n", "the file must be restored");

  const passing = mutate(target, ["node", argv], {}, ["--no-baseline"]);
  assert.equal(passing.status, 1, passing.stdout + passing.stderr);
});

test("an unknown argument before the -- is refused", (t) => {
  const { target, probe } = scratch(t);
  const run = mutate(target, ["node", probe], {}, ["--no-basline"]);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /Unknown argument before the --: --no-basline/);
});

test("an edit made during the first run is not overwritten", (t) => {
  const { dir, target } = scratch(t);
  const edit = join(dir, "edit.mjs");
  writeFileSync(
    edit,
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(target)}, 'before, edited');\n`,
  );
  const run = mutate(target, ["node", edit]);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /changed during the first run/);
  assert.equal(readFileSync(target, "utf8"), "before, edited");
});

test("a process the command leaves behind does not hold the verdict up", (t) => {
  const { dir, target } = scratch(t);
  const leave = join(dir, "leave.mjs");
  writeFileSync(
    leave,
    "import { spawn } from 'node:child_process';\n" +
      "spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'inherit', detached: true }).unref();\n",
  );
  const started = Date.now();
  const run = mutate(target, ["node", leave], {}, ["--no-baseline"]);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.ok(Date.now() - started < 15_000, "it must not wait for the process left behind");
});

for (const [when, sees] of [
  ["first", "before"],
  ["second", "after"],
]) {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    test(`${signal} during the ${when} run leaves the file as it was`, {
      skip: WINDOWS && "on Windows a signal from outside ends a process without asking it",
    }, async (t) => {
      const { dir, target } = scratch(t);
      const wait = join(dir, "wait.mjs");
      // Passes at once unless the file holds what this case waits for.
      writeFileSync(
        wait,
        "import { readFileSync } from 'node:fs';\n" +
          `if (readFileSync(${JSON.stringify(target)}, 'utf8') === '${sees}\\n') {\n` +
          "  console.log('WAITING ' + process.pid);\n  setTimeout(() => {}, 30000);\n}\n",
      );
      const run = spawn(
        process.execPath,
        [MUTATE, target, "--from", "before", "--to", "after", "--", "node", wait],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      const ended = new Promise((done) => run.on("exit", done));
      let output = "";
      const pid = await new Promise((found) => {
        run.stdout.on("data", (chunk) => {
          output += chunk;
          const line = /WAITING (\d+)/.exec(output);
          if (line) found(Number(line[1]));
        });
      });
      assert.equal(readFileSync(target, "utf8"), `${sees}\n`, "the run it waits for");
      const started = Date.now();
      run.kill(signal);
      assert.equal(await ended, 128 + constants.signals[signal]);
      assert.ok(Date.now() - started < 10_000, "it must not wait for the command");
      assert.equal(readFileSync(target, "utf8"), "before\n");
      await gone(pid);
    });
  }
}

// The command itself ends too; a zombie nobody reaps (no init in the container) counts as gone.
async function gone(pid) {
  for (let look = 0; look < 50; look += 1) {
    const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
    if (!state.error && (!state.stdout.trim() || state.stdout.trim().startsWith("Z"))) return;
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((next) => setTimeout(next, 100));
  }
  assert.fail(`the command ${pid} still runs`);
}

test("a command that exits 0 means the test does not bite", (t) => {
  const { target, argv } = scratch(t);
  const run = mutate(target, ["node", argv]);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /The command passed even though the change was undone\./);
});

test("a command that cannot start is an error, not a bite", (t) => {
  const { target } = scratch(t);
  const run = mutate(target, ["no-such-program-for-mutate-test"]);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /Could not start no-such-program-for-mutate-test/);
  assert.equal(readFileSync(target, "utf8"), "before\n", "the file must be restored");
});

test("an npm script runs, with its arguments and its exit code", (t) => {
  const { dir, target } = scratch(t);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "mutate-probe",
      private: true,
      scripts: { probe: "node argv.mjs", look: "node probe.mjs" },
    }),
  );
  const ok = mutate(target, ["npm", "--prefix", dir, "run", "--silent", "probe", "--", "a b"]);
  assert.deepEqual(ok.received, ["a b"], ok.stdout + ok.stderr);
  assert.equal(ok.status, 1, "a passing npm script means the test does not bite");

  const failing = mutate(target, ["npm", "--prefix", dir, "run", "--silent", "look"]);
  assert.equal(failing.status, 0, failing.stdout + failing.stderr);
  assert.match(failing.stdout, /the test bites/);
});

test("a batch file forwarding %* receives its arguments unchanged", {
  skip: !WINDOWS && "batch files exist only on Windows",
}, (t) => {
  const { dir, target } = scratch(t);
  // Shaped like npm.cmd and the node_modules/.bin shims: hand everything on with %*.
  const shim = join(dir, "probe shim.cmd");
  writeFileSync(shim, `@"${process.execPath}" "%~dp0argv.mjs" %*\r\n`);
  const run = mutate(target, [shim, ...AWKWARD]);
  assert.deepEqual(run.received, AWKWARD, run.stdout + run.stderr);
});

function gitBash() {
  // Git for Windows' bash, found next to git itself -- not whatever `bash` the PATH
  // offers first, which from PowerShell is WSL's System32\bash.exe.
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    if (!existsSync(join(dir, "git.exe"))) continue;
    const bash = join(dirname(dir), "bin", "bash.exe");
    if (existsSync(bash)) return bash;
  }
  return undefined;
}

const BASH = WINDOWS ? gitBash() : undefined;

test('bash -c "exit 1" fails and bash -c "exit 0" passes', {
  skip:
    (!WINDOWS && "the cmd.exe quoting this guards against exists only on Windows") ||
    (!BASH && "Git Bash was not found next to git.exe"),
}, (t) => {
  const { target } = scratch(t);
  const failing = mutate(target, [BASH, "-c", "exit 1"], {}, ["--no-baseline"]);
  assert.equal(failing.status, 0, failing.stdout + failing.stderr);
  assert.match(failing.stdout, /The command failed \(code 1\)/);

  const passing = mutate(target, [BASH, "-c", "exit 0"]);
  assert.equal(passing.status, 1, passing.stdout + passing.stderr);
});

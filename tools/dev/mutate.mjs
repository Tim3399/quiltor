import { spawn } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { delimiter, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/*
 * The counter-check for a test: undo the fix and see whether the test notices.
 *
 * A test that is green after a fix proves nothing -- it might have been green before
 * anything was right. That has already happened in this tree: a geometry test passed while
 * the bug was back in, because the column it measured was not on screen at all.
 *
 *   node tools/dev/mutate.mjs <file> --from "<text>" --to "<text>" [--no-baseline] -- <command ...>
 *
 * The command runs twice: first on the file as it is, where it must pass, then with the text
 * replaced, where it must fail. Without the first run a mistyped command counted as a bite:
 * it failed, only not because of the change (T-520). `--no-baseline` leaves the first run out
 * and the verdict then says that the proof is incomplete.
 *
 * Exit codes: 0 the command failed with the change, 1 it passed all the same, 2 nothing was
 * checked (wrong arguments, text not found, command not startable, file changed meanwhile),
 * 5 the command is already red without the change. 128 + the signal after an interruption.
 *
 * The file is restored afterwards, even if the command crashes or somebody interrupts with
 * SIGINT, SIGTERM or SIGHUP. Nothing can be restored after SIGKILL, nor after a kill from
 * outside on Windows: that is how gate.mjs ends a run over its time limit.
 *
 * Every argument after -- reaches the command exactly as this script received it. No shell
 * sits in between: a shell would re-split and re-interpret the arguments, and on Windows
 * cmd.exe turned `bash -c "exit 1"` into `bash -c exit 1` -- a command that passes, so a
 * mutation that was never checked read as "does not bite". See commandLine below.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const EXIT_ALREADY_RED = 5;
// How much of the red run is shown again beside the verdict.
const TAIL_LINES = 30;
const TAIL_BYTES = 64 * 1024;
// How long output may still come after the command ended: a process it left behind can hold
// the pipes open for ever.
const DRAIN_MS = 2000;

function fail(text) {
  console.error(text);
  process.exit(2);
}

const args = process.argv.slice(2);
const separator = args.indexOf("--");
if (separator < 0) fail("The -- before the command is missing.");

const [file, ...rest] = args.slice(0, separator);
const command = args.slice(separator + 1);
if (!file || !command.length) fail("Usage: mutate.mjs <file> --from X --to Y -- <command>");

let from;
let to = "";
let baseline = true;
while (rest.length) {
  const option = rest.shift();
  if (option === "--from") from = rest.shift();
  else if (option === "--to") to = rest.shift() ?? "";
  else if (option === "--no-baseline") baseline = false;
  else fail(`Unknown argument before the --: ${option}`);
}
if (from === undefined)
  fail("--from is missing: without the text to replace there is nothing to do.");

const path = resolve(ROOT, file);
const original = readFileSync(path, "utf8");
if (!original.includes(from)) fail(`Not found in ${file}: ${from.slice(0, 60)}`);

const occurrences = original.split(from).length - 1;
console.log(`${file}: ${occurrences}× "${from.slice(0, 50)}" -> "${to.slice(0, 50)}"`);

let mutated = false;
function restore() {
  if (!mutated) return;
  mutated = false;
  writeFileSync(path, original);
  console.log(`${file} restored.`);
}
let running;
process.on("exit", restore);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    restore();
    running?.kill(signal);
    process.exit(128 + constants.signals[signal]);
  });
}

process.exitCode = await check();

async function check() {
  if (baseline) {
    console.log("--- 1 of 2: without the change, must pass");
    const clean = await runCommand(command[0], command.slice(1));
    if (clean.error) return notStarted(clean);
    if (clean.status !== 0) {
      console.log(`\nThe command already fails without the change (${how(clean)}).`);
      console.log(`So it says nothing about the change. ${file} was not touched.`);
      return EXIT_ALREADY_RED;
    }
    // Restoring writes back what was read above, so an edit made meanwhile would be lost.
    if (readFileSync(path, "utf8") !== original) {
      console.error(`${file} changed during the first run. Nothing was checked.`);
      return 2;
    }
    console.log("--- 2 of 2: with the change, must fail");
  }

  mutated = true;
  writeFileSync(path, original.split(from).join(to));
  const run = await runCommand(command[0], command.slice(1));
  restore();
  // The command never ran, so it says nothing about the mutation either way.
  if (run.error) return notStarted(run);

  console.log("");
  if (run.status === 0) {
    console.log("The command passed even though the change was undone.");
    console.log("So the test does not check what it claims to check.");
    return 1;
  }
  // Once more, beside the verdict: a log that keeps stdout and stderr apart has the reason
  // somewhere else, and a reason nobody sees is how a usage error passed for a bite.
  console.log("--- the end of the red run");
  console.log(run.tail);
  console.log("---");
  if (baseline) {
    console.log(`The command failed (${how(run)}) -- the test bites.`);
  } else {
    console.log(`The command failed (${how(run)}). INCOMPLETE: --no-baseline left out the run`);
    console.log("without the change, so nothing shows that the command passes there.");
  }
  return 0;
}

function how(run) {
  return run.status === null ? `signal ${run.signal}` : `code ${run.status}`;
}

function notStarted(run) {
  console.error(`Could not start ${command[0]}: ${run.error.message}`);
  return 2;
}

/*
 * Starts the command, passes its output on as it comes and keeps the end of it.
 *
 * Not spawnSync: that blocks this process until the command is over, and a signal sent to
 * it alone would be handled only then.
 */
function runCommand(program, programArgs) {
  return new Promise((done) => {
    const [found, args, options] = commandLine(program, programArgs);
    const child = spawn(found, args, {
      ...options,
      cwd: ROOT,
      stdio: ["inherit", "pipe", "pipe"],
    });
    running = child;
    let kept = Buffer.alloc(0);
    for (const [stream, target] of [
      [child.stdout, process.stdout],
      [child.stderr, process.stderr],
    ]) {
      stream.on("data", (chunk) => {
        target.write(chunk);
        kept = Buffer.concat([kept, chunk]).subarray(-TAIL_BYTES);
      });
    }
    let over = false;
    const finish = (result) => {
      if (over) return;
      over = true;
      running = undefined;
      child.stdout.destroy();
      child.stderr.destroy();
      const lines = kept.toString("utf8").trimEnd().split(/\r?\n/);
      done({ ...result, tail: lines.slice(-TAIL_LINES).join("\n") || "(no output)" });
    };
    child.on("error", (error) => finish({ error }));
    child.on("exit", (status, signal) => {
      const drained = setTimeout(() => finish({ status, signal }), DRAIN_MS);
      child.on("close", () => {
        clearTimeout(drained);
        finish({ status, signal });
      });
    });
  });
}

/*
 * What to start so that the command runs without a shell and its arguments arrive unchanged:
 * program, arguments, options.
 *
 * On Linux and macOS that is all there is to it. On Windows two things need doing by hand,
 * because a shell used to do them:
 *
 * - Finding the program. Node looks for the bare name and for .com/.exe only, so `npm`
 *   and `npx` -- which are npm.cmd and npx.cmd -- would not be found. The PATH is searched
 *   here with PATHEXT, in the PATH's own order, the way the calling shell would.
 * - Running a .cmd or .bat. Windows can only start a batch file through cmd.exe, and Node
 *   refuses to do it with shell: false. Here cmd.exe gets one command line in which every
 *   argument is quoted by the rules programs use to split their command line, and every
 *   cmd metacharacter -- the quotes included -- is escaped with a caret, so cmd never sees
 *   an open quote, a & or a %VAR%. The carets are doubled, because npm.cmd, npx.cmd and the
 *   node_modules/.bin shims hand %* on to the next program, and cmd parses that line a
 *   second time. This is the scheme cross-spawn uses for the same shims.
 *
 * Any other program is started directly, and Node quotes its arguments itself.
 */
function commandLine(program, programArgs) {
  if (process.platform !== "win32") return [program, programArgs, {}];

  const found = findOnWindows(program);
  if (!found || !/^\.(cmd|bat)$/i.test(extname(found))) return [found ?? program, programArgs, {}];

  const line = [escapeCmdMeta(found), ...programArgs.map(quoteForBatch)].join(" ");
  return [
    process.env.ComSpec || "cmd.exe",
    ["/d", "/s", "/c", `"${line}"`],
    { windowsVerbatimArguments: true },
  ];
}

function findOnWindows(program) {
  const extensions = (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const candidates = (base) => (extname(base) ? [base] : extensions.map((ext) => base + ext));
  const isFile = (path) => {
    try {
      return statSync(path).isFile();
    } catch (error) {
      // An app execution alias in WindowsApps (python.exe, py.exe) cannot be stat'ed, but
      // it can be started -- the calling shell would pick it, so this does too.
      return error.code === "EACCES";
    }
  };

  if (/[\\/]/.test(program)) {
    const base = isAbsolute(program) ? program : resolve(ROOT, program);
    return candidates(base).find(isFile);
  }
  for (const dir of (process.env.PATH || "").split(delimiter).filter(Boolean)) {
    const hit = candidates(join(dir.replace(/^"(.*)"$/, "$1"), program)).find(isFile);
    if (hit) return hit;
  }
  return undefined;
}

function escapeCmdMeta(text) {
  return text.replace(/([()\][%!^"`<>&|;, *?])/g, "^$1");
}

function quoteForBatch(arg) {
  // Quote for the program's own argument splitting (CommandLineToArgvW): backslashes double
  // only where a quote follows them, and an embedded quote becomes \".
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
  // Then escape for cmd twice: once for the cmd.exe line, once for the batch file's %*.
  return escapeCmdMeta(escapeCmdMeta(quoted));
}

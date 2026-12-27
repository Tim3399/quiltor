import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * What a spec needs to run Python processes of its own beside the suite's server on :8010:
 * the interpreter, a free loopback port, waiting until a process answers, and stopping it.
 * Shared by the real sync endpoint (T-164) and the test-hooks server (T-61 part 8a).
 */

export const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/**
 * `PLAYWRIGHT_PYTHON` when set; otherwise the pinned 3.12 through the Windows launcher, else
 * `python3` and `python`. In CI that is the interpreter pip installed the application into,
 * which is the one that can import it.
 */
export function pythonCommand(): [string, string[]] {
  const candidates: Array<[string, string[]]> = process.env.PLAYWRIGHT_PYTHON
    ? [[process.env.PLAYWRIGHT_PYTHON, []]]
    : process.platform === "win32"
      ? [
          ["py", ["-3.12"]],
          ["python", []],
        ]
      : [
          ["python3", []],
          ["python", []],
        ];
  for (const [command, prefix] of candidates) {
    if (spawnSync(command, [...prefix, "-c", "import sys"]).status === 0) return [command, prefix];
  }
  throw new Error("No Python found for a spec's own server; set PLAYWRIGHT_PYTHON.");
}

/** Folders and files of the person at this machine that would win over QUILTOR_HOME. */
const MACHINE_PATHS = new Set([
  "QUILTOR_DATA_DIR",
  "QUILTOR_MODELS_DIR",
  "QUILTOR_LOG_FILE",
  "QUILTOR_AI_BINARY",
  "QUILTOR_AI_MODEL",
]);

/**
 * This process's environment for a spec's own Quiltor: whatever the machine has set, data,
 * models and settings lie below `home`, and a sign-in stays in memory (D-T-527-2).
 */
function isolatedEnvironment(home: string): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env).filter(([name]) => !MACHINE_PATHS.has(name));
  return {
    ...Object.fromEntries(inherited),
    QUILTOR_HOME: home,
    QUILTOR_CREDENTIAL_BACKEND: "memory",
  };
}

/**
 * The ports the Fetch standard blocks (https://fetch.spec.whatwg.org/#bad-port). Node's
 * fetch answers them with "bad port" and Chromium refuses to load them, so a server there
 * runs and is never reached. The Windows CI moves the dynamic range down to 10000, which
 * makes 10080 an ordinary answer of listen(0).
 */
const BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);

function anyPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

export async function freePort(): Promise<number> {
  for (;;) {
    const port = await anyPort();
    if (!BAD_PORTS.has(port)) return port;
  }
}

/** fetch says only "fetch failed"; the reason ("bad port", ECONNREFUSED) is in its cause. */
function describeFetchError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause as { message?: string; code?: string } | undefined;
  const reason = cause?.message || cause?.code;
  return reason ? `${error.message} (${reason})` : error.message;
}

async function waitFor(url: string, process_: ChildProcess, output: () => string) {
  const deadline = Date.now() + 45_000;
  let last = "no request was made";
  while (Date.now() < deadline) {
    if (process_.exitCode !== null) break;
    try {
      const response = await fetch(url);
      if (response.status < 500) return;
      last = `status ${response.status}`;
    } catch (error) {
      // Usually just not listening yet.
      last = describeFetchError(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${url} did not come up. Last attempt: ${last}.\n${output()}`);
}

async function terminate(child: ChildProcess) {
  if (child.exitCode !== null || child.pid === undefined) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  // The Windows launcher starts the interpreter as a child, so kill the whole tree there.
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
  } else {
    child.kill("SIGTERM");
  }
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
}

/** Python processes of one spec: they share a scratch folder and end together. */
export class PythonProcesses {
  readonly scratch: string;
  private readonly python = pythonCommand();
  private readonly children: ChildProcess[] = [];
  private readonly logs: string[] = [];

  /** `home`: the folder in the scratch folder that is every process's QUILTOR_HOME. */
  constructor(
    prefix: string,
    private readonly home: string,
  ) {
    this.scratch = mkdtempSync(join(tmpdir(), prefix));
  }

  /** Starts a process and waits until all its addresses answer. */
  async start(
    name: string,
    args: string[],
    environment: Record<string, string>,
    ...urls: string[]
  ): Promise<void> {
    const [python, prefix] = this.python;
    const child = spawn(python, [...prefix, ...args], {
      cwd: ROOT,
      env: {
        ...isolatedEnvironment(join(this.scratch, this.home)),
        PYTHONUNBUFFERED: "1",
        ...environment,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const collect = (chunk: Buffer) => this.logs.push(`[${name}] ${chunk.toString()}`);
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    this.children.push(child);
    for (const url of urls) await waitFor(url, child, this.output);
  }

  /** The tail of what the processes wrote, for a failure report. */
  readonly output = () => this.logs.join("").slice(-4000);

  readonly stop = async () => {
    await Promise.all(this.children.map(terminate));
    // Windows may free a dead process's locks (`.quiltor-processes`, T-437) a moment after it ended.
    rmSync(this.scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
}

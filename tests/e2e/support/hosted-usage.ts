import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  freePort,
  isolatedEnvironment,
  pythonCommand,
  ROOT,
  terminate,
  waitFor,
} from "./python-process";

/**
 * A metered hosted Quiltor for the product suite, with its ledger and its refusals real (T-584,
 * F-584-4). Nothing of /api/assistant/usage or of the 429 is stubbed.
 *
 * - `usage_stack.py`: the token issuer a hosted sign-in goes through (premium role) and an
 *   OpenAI-compatible endpoint that only says it is there, so the server engine is on offer;
 * - a limits file with a price above zero and two accounts' worth of the default limits;
 * - `seed_usage_ledger.py`: the ledger, filled before the server starts;
 * - Quiltor itself, hosted (OIDC), on its own data folder, started by `usage_server.py` so that
 *   the meter's clock stands at METER_TIME.
 *
 * The suite's server on :8010 is a single local owner and stays untouched.
 */

/** The day limit of every account in the limits file, in micro-dollars. */
const DAY_MICRO = 1_000_000;
/** An account at 85 % of its day: the share and the notice show. */
export const NEARLY_SPENT = "e2e-nearly-spent";
/** An account at 100 % of its day: the server engine refuses it. */
export const SPENT = "e2e-spent";

const HOST = "quiltor-e2e";
/** What the time is for the meter, for as long as the server runs. */
const METER_TIME = "2026-12-21T15:00:00+00:00";
/** When the day of METER_TIME ends, as the server words it. */
export const DAY_RESET = "2026-12-22T00:00:00Z";

export interface HostedUsage {
  quiltorUrl: string;
  /** Who the next sign-in through the issuer is. */
  signInAs: (sub: string) => Promise<void>;
  stop: () => Promise<void>;
}

function limitsFile(path: string) {
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      host: HOST,
      periodAnchorDay: 4,
      userDefaults: { dayMicro: DAY_MICRO, monthMicro: 10_000_000, overrunAllowanceMicro: 50_000 },
      hostLimits: { admissionMicro: 170_000_000, hardMicro: 180_000_000 },
      accounts: {},
      prices: {
        "e2e-model": {
          version: "e2e-1",
          inputMicroPerMTok: 3_000_000,
          outputMicroPerMTok: 15_000_000,
          cacheReadMicroPerMTok: 300_000,
          cacheWriteMicroPerMTok: 3_750_000,
          inputSafetyFactor: 1,
        },
      },
    }),
  );
}

export async function startHostedUsage(): Promise<HostedUsage> {
  const [python, prefix] = pythonCommand();
  const scratch = mkdtempSync(join(tmpdir(), "quiltor-e2e-usage-"));
  const data = join(scratch, "data");
  mkdirSync(data);
  const limits = join(scratch, "assistant-limits.json");
  limitsFile(limits);
  const [issuerPort, aiPort, quiltorPort] = await Promise.all([freePort(), freePort(), freePort()]);
  const issuerUrl = `http://127.0.0.1:${issuerPort}`;
  const aiUrl = `http://127.0.0.1:${aiPort}`;
  const quiltorUrl = `http://127.0.0.1:${quiltorPort}`;
  const children: ChildProcess[] = [];
  const logs: string[] = [];
  const launch = (name: string, args: string[], environment: Record<string, string>) => {
    const child = spawn(python, [...prefix, ...args], {
      cwd: ROOT,
      env: { ...isolatedEnvironment(join(scratch, "home")), PYTHONUNBUFFERED: "1", ...environment },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const collect = (chunk: Buffer) => logs.push(`[${name}] ${chunk.toString()}`);
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    children.push(child);
    return child;
  };
  const stop = async () => {
    await Promise.all(children.map(terminate));
    rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  const output = () => logs.join("").slice(-4000);

  try {
    const seeded = spawnSync(
      python,
      [
        ...prefix,
        "tests/e2e/support/seed_usage_ledger.py",
        data,
        HOST,
        METER_TIME,
        `${NEARLY_SPENT}=${(DAY_MICRO * 85) / 100}`,
        `${SPENT}=${DAY_MICRO}`,
      ],
      { cwd: ROOT, env: { ...process.env, PYTHONPATH: join(ROOT, "src") }, encoding: "utf-8" },
    );
    if (seeded.status !== 0) throw new Error(`Seeding the ledger failed:\n${seeded.stderr}`);

    const stack = launch(
      "stack",
      ["tests/e2e/support/usage_stack.py", String(issuerPort), String(aiPort)],
      { PYTHONPATH: ROOT },
    );
    await waitFor(`${issuerUrl}/.well-known/openid-configuration`, stack, output);
    await waitFor(`${aiUrl}/v1/models`, stack, output);

    const server = ["tests/e2e/support/usage_server.py", METER_TIME];
    const quiltor = launch("quiltor", [...server, String(quiltorPort), "--no-open"], {
      QUILTOR_DATA_DIR: data,
      QUILTOR_OIDC_ISSUER: issuerUrl,
      QUILTOR_OIDC_CLIENT_ID: "quiltor-desktop",
      QUILTOR_OIDC_ALLOW_INSECURE_LOOPBACK: "1",
      QUILTOR_PUBLIC_URL: quiltorUrl,
      QUILTOR_AI_URL: aiUrl,
      QUILTOR_AI_KEY: "e2e-key",
      QUILTOR_AI_MODEL_NAME: "e2e-model",
      QUILTOR_ASSISTANT_LIMITS_FILE: limits,
    });
    await waitFor(`${quiltorUrl}/`, quiltor, output);

    const signInAs = async (sub: string) => {
      const answer = await fetch(`${aiUrl}/test/sign-in-as`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sub }),
      });
      if (!answer.ok) throw new Error(`The issuer did not take ${sub}: ${answer.status}`);
    };
    return { quiltorUrl, signInAs, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

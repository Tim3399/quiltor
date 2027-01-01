import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { freePort, PythonProcesses, ROOT } from "./python-process";

/**
 * A hosted Quiltor whose server engine is an outside provider, for the product suite (T-713):
 * the token issuer of `usage_stack.py` (premium role) and Quiltor itself, hosted (OIDC), with a
 * fake engine in place of the provider (`consent_server.py`). No key, no call leaves the machine.
 */
export interface HostedConsent {
  quiltorUrl: string;
  /** Who the next sign-in through the issuer is. */
  signInAs: (sub: string) => Promise<void>;
  stop: () => Promise<void>;
}

export async function startHostedConsent(): Promise<HostedConsent> {
  const processes = new PythonProcesses("quiltor-e2e-consent-", "home");
  const data = join(processes.scratch, "data");
  mkdirSync(data);
  const [issuerPort, aiPort, quiltorPort] = await Promise.all([freePort(), freePort(), freePort()]);
  const issuerUrl = `http://127.0.0.1:${issuerPort}`;
  const aiUrl = `http://127.0.0.1:${aiPort}`;
  const quiltorUrl = `http://127.0.0.1:${quiltorPort}`;
  try {
    await processes.start(
      "stack",
      ["tests/e2e/support/usage_stack.py", String(issuerPort), String(aiPort)],
      { PYTHONPATH: ROOT },
      `${issuerUrl}/.well-known/openid-configuration`,
      `${aiUrl}/v1/models`,
    );
    await processes.start(
      "quiltor",
      ["tests/e2e/support/consent_server.py", String(quiltorPort), "--no-open"],
      {
        QUILTOR_DATA_DIR: data,
        QUILTOR_OIDC_ISSUER: issuerUrl,
        QUILTOR_OIDC_CLIENT_ID: "quiltor-desktop",
        QUILTOR_OIDC_ALLOW_INSECURE_LOOPBACK: "1",
        QUILTOR_PUBLIC_URL: quiltorUrl,
        QUILTOR_AI_PROVIDER: "anthropic",
      },
      `${quiltorUrl}/`,
    );
    const signInAs = async (sub: string) => {
      const answer = await fetch(`${aiUrl}/test/sign-in-as`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sub }),
      });
      if (!answer.ok) throw new Error(`The issuer did not take ${sub}: ${answer.status}`);
    };
    return { quiltorUrl, signInAs, stop: processes.stop };
  } catch (error) {
    await processes.stop();
    throw error;
  }
}

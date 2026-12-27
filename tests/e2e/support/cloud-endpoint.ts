import { join } from "node:path";
import { freePort, PythonProcesses, ROOT } from "./python-process";

/**
 * A real sync setup for the product suite, with nothing on the wire stubbed (T-164, D-87).
 *
 * Three processes on free loopback ports, each with its own scratch directory:
 *
 * - the token issuer (`cloud_issuer.py`, the repository's FakeIssuer) that a sign-in goes
 *   through and that the backup server asks about every token,
 * - the reference backup server (`services/backup-server/server.py`) -- the very file that
 *   ships, not a fake -- as the sync endpoint,
 * - a second Quiltor instance, with no target configured, so a person sets one up and signs in.
 *
 * The suite's shared server on :8010 stays untouched: it has no token for any endpoint, and
 * a run that changes its environment would change every other spec with it.
 *
 * Python, ports and stopping come from support/python-process.ts.
 */

export interface CloudEndpoint {
  /** Where the browser talks to: the second Quiltor instance. */
  quiltorUrl: string;
  /** The address a person types into the sync tab: the backup server. */
  endpointUrl: string;
  stop: () => Promise<void>;
}

export async function startCloudEndpoint(): Promise<CloudEndpoint> {
  const processes = new PythonProcesses("quiltor-e2e-cloud-", "quiltor");
  const [issuerPort, endpointPort, quiltorPort] = await Promise.all([
    freePort(),
    freePort(),
    freePort(),
  ]);
  const issuerUrl = `http://127.0.0.1:${issuerPort}`;
  const endpointUrl = `http://127.0.0.1:${endpointPort}`;

  try {
    await processes.start(
      "issuer",
      ["tests/e2e/support/cloud_issuer.py", String(issuerPort)],
      { PYTHONPATH: ROOT },
      `${issuerUrl}/.well-known/openid-configuration`,
    );

    await processes.start(
      "endpoint",
      ["services/backup-server/server.py", "--host", "127.0.0.1", "--port", String(endpointPort)],
      {
        QUILTOR_BACKUP_ROOT: join(processes.scratch, "endpoint"),
        QUILTOR_BACKUP_OIDC_ISSUER: issuerUrl,
        QUILTOR_BACKUP_OIDC_CLIENT_ID: "quiltor-backup",
        QUILTOR_BACKUP_OIDC_CLIENT_SECRET: "e2e-secret",
        QUILTOR_BACKUP_PUBLIC_URL: endpointUrl,
        QUILTOR_BACKUP_OIDC_ALLOW_INSECURE_LOOPBACK: "1",
      },
      `${endpointUrl}/.well-known/oauth-protected-resource`,
    );

    const quiltorUrl = `http://127.0.0.1:${quiltorPort}`;
    await processes.start(
      "quiltor",
      ["apps/web/server.py", String(quiltorPort), "--no-open"],
      { QUILTOR_BACKUP_OIDC_ALLOW_INSECURE_LOOPBACK: "1" },
      `${quiltorUrl}/`,
    );
    return { quiltorUrl, endpointUrl, stop: processes.stop };
  } catch (error) {
    await processes.stop();
    throw error;
  }
}

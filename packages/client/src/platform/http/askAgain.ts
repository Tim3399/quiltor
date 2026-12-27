import { isExporting } from "../exportClock";
import { delay } from "./abort";

/**
 * While this window makes a PDF, a desktop window in private mode carries the print page's
 * read-only session until the export's answer brings its own back (T-555). What the server
 * refuses to that session then, by the code of its own, is only refused for now, and nothing of
 * it was carried out: every call of this window is asked again until the export has its answer.
 */
const AGAIN_MS = 1000;

async function isForbidden(response: Response): Promise<boolean> {
  if (response.status !== 403) return false;
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as { error?: { code?: unknown } } | null;
  return body?.error?.code === "auth.render_session";
}

export async function askAgainWhileExporting(
  call: () => Promise<Response>,
  signal?: AbortSignal | null,
): Promise<Response> {
  while (true) {
    // Sent or answered during an export: the answer may arrive just after the export's own.
    const during = isExporting();
    const response = await call();
    if (!(during || isExporting()) || !(await isForbidden(response))) return response;
    await delay(AGAIN_MS, signal);
  }
}

/**
 * While this window makes a PDF, a desktop window in private mode carries the print page's
 * read-only session until the export's answer brings its own back (T-555). What the server
 * forbids then is only refused for now, and nothing of it was carried out: every call of this
 * window is asked again until the export has its answer.
 */
const AGAIN_MS = 1000;
let exporting = 0;
const clocks = new Set<() => void>();

function turnClocks(): void {
  for (const turn of clocks) turn();
}

export async function whileExporting<T>(work: () => Promise<T>): Promise<T> {
  exporting += 1;
  turnClocks();
  try {
    return await work();
  } finally {
    exporting -= 1;
    turnClocks();
  }
}

/**
 * A caller's limit on the time it waits for the server. It stands still while this window makes
 * a PDF: a call asked again is waiting for the export, not for an answer. Returns what ends it.
 */
export function limitWaiting(ms: number, expire: () => void): () => void {
  let left = ms;
  let since: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const turn = () => {
    if (exporting === 0 && since === undefined) {
      since = Date.now();
      timer = setTimeout(expire, left);
    } else if (exporting > 0 && since !== undefined) {
      clearTimeout(timer);
      left -= Date.now() - since;
      since = undefined;
    }
  };
  turn();
  clocks.add(turn);
  return () => {
    clocks.delete(turn);
    clearTimeout(timer);
  };
}

async function isForbidden(response: Response): Promise<boolean> {
  if (response.status !== 403) return false;
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as { error?: { code?: unknown } } | null;
  return body?.error?.code === "auth.forbidden";
}

function pause(signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException("The operation was aborted.", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, AGAIN_MS);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}

export async function askAgainWhileExporting(
  call: () => Promise<Response>,
  signal?: AbortSignal | null,
): Promise<Response> {
  while (true) {
    // Sent or answered during an export: the answer may arrive just after the export's own.
    const during = exporting > 0;
    const response = await call();
    if (!(during || exporting > 0) || !(await isForbidden(response))) return response;
    await pause(signal);
  }
}

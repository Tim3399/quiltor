/**
 * The PDF exports of this window that are under way (T-555). The server may refuse calls while
 * one runs, so whoever limits the time it waits for the server lets the limit stand still.
 */
let exporting = 0;
const clocks = new Set<() => void>();

function turnClocks(): void {
  for (const turn of clocks) turn();
}

export function isExporting(): boolean {
  return exporting > 0;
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

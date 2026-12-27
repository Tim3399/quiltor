import { isRecord } from "../../shared/isRecord";
import type { NativeBridgeV1 } from "./nativeBridgeV1";

// The page's end of the native bridge's transport (T-277), which needs no `eval`. The messages
// are described in contracts/native-bridge/README.md, section "Transport".

declare global {
  interface Window {
    pywebview?: { state?: Record<string, unknown> };
  }
}

type NativeRequest = Parameters<NativeBridgeV1["invoke"]>[0];

const EVENT = "quiltor:native";
const REQUEST = "quiltorRequest";
/** pywebview's prefix for a change that stays in the page. */
const PAGE_ONLY = "__pywebviewHaltUpdate__";

/** Until the host has taken a request, and for each started 10 MB of a file on top. */
const ACCEPT_MS = 10_000;
const ACCEPT_MS_PER_10_MB = 1_000;
const ENCODED_10_MB = (10_000_000 / 3) * 4;
/** Until it has answered one it took. A file has no such limit: its dialog is open. */
const ANSWER_MS = 10_000;

interface Waiting {
  request: NativeRequest;
  retried: boolean;
  timer: number;
  settle(answer: unknown): void;
  fail(): void;
}

// The key stays in this module: not on `window`, not in storage, in an address or in an error.
let key = "";
let newest = 0;
const waiting = new Map<string, Waiting>();

function takeGreeting(greeting: unknown): void {
  if (!isRecord(greeting) || typeof greeting.key !== "string") return;
  // Two loads can overtake each other on their way here.
  if (typeof greeting.number !== "number" || greeting.number <= newest) return;
  newest = greeting.number;
  key = greeting.key;
}

function acceptLimit({ operation, payload }: NativeRequest): number {
  if (operation !== "file.save") return ACCEPT_MS;
  return ACCEPT_MS + Math.ceil(payload.content.length / ENCODED_10_MB) * ACCEPT_MS_PER_10_MB;
}

function send(entry: Waiting): void {
  const state = globalThis.window.pywebview?.state;
  try {
    if (!state) throw new Error("The desktop window has no bridge.");
    state[REQUEST] = { key, request: entry.request };
    // The page's own copy of the state must not keep a whole book in memory.
    state[PAGE_ONLY + REQUEST] = null;
  } catch {
    entry.fail();
  }
}

/**
 * The host took the request. It may have opened the address already when no answer comes, and a
 * second try could open it twice, so that one ends as the host's refusal and not as a failure.
 */
function accepted(entry: Waiting): void {
  const { id, operation, version } = entry.request;
  if (operation === "session.reopen") return; // its limit counts from the request
  window.clearTimeout(entry.timer);
  if (operation === "file.save") return;
  const error = { code: "native_bridge.no_answer", retryable: false };
  entry.timer = window.setTimeout(() => entry.settle({ version, id, ok: false, error }), ANSWER_MS);
}

function hear(event: Event): void {
  let message: unknown;
  try {
    message = JSON.parse((event as CustomEvent<string>).detail);
  } catch {
    return;
  }
  if (!isRecord(message)) return;
  if (message.greeting !== undefined) takeGreeting(message.greeting);
  // An answer nobody waits for any more, or one for an earlier page, ends here.
  const entry = typeof message.id === "string" ? waiting.get(message.id) : undefined;
  if (!entry) return;
  // Tells the host that somebody still waits: it opens an address only then.
  event.preventDefault();
  if (message.kind === "accepted") accepted(entry);
  else if (message.kind === "answer") entry.settle(message.answer);
  else if (message.kind === "refused") {
    // Not carried out, so nothing happens twice. The refusal has brought the current key.
    if (entry.retried) entry.settle(message.answer);
    else {
      entry.retried = true;
      send(entry);
    }
  }
}

const port: NativeBridgeV1 = {
  invoke(request) {
    return new Promise((resolve, reject) => {
      const over = (end: () => void) => {
        window.clearTimeout(entry.timer);
        waiting.delete(request.id);
        end();
      };
      const entry: Waiting = {
        request,
        retried: false,
        timer: 0,
        settle: (answer) => over(() => resolve(answer)),
        fail: () => over(() => reject(new Error("The desktop window did not answer."))),
      };
      waiting.set(request.id, entry);
      // Once, for a second try as well: a refusal comes at once or not at all.
      entry.timer = window.setTimeout(entry.fail, acceptLimit(request));
      send(entry);
    });
  },
};

/**
 * The bridge of the desktop window, or null in a browser. A request the host never took rejects.
 * A page without a key yet sends its request all the same: the refusal brings the key.
 */
export function desktopPort(): NativeBridgeV1 | null {
  return globalThis.window.pywebview?.state ? port : null;
}

// From the start, so that the first greeting is heard and no large file is sent twice.
window.addEventListener(EVENT, hear);

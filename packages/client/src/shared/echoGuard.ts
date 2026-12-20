/**
 * What an editor has reported to its owner and has not got back yet (T-454).
 *
 * An owner that keeps the text in React state hands every report back as a prop, one render
 * later. When the author has typed on by then, that prop is an older text of the editor's own,
 * and writing it into the document would undo the newer keys. The guard tells such an echo from
 * a value that really comes from outside.
 */

/** More reports than this without a render mean nothing any more; the oldest are forgotten. */
export const MAX_OPEN_REPORTS = 2000;

/** Length and an order-sensitive hash: two swapped characters are the very symptom of T-454. */
export function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  }
  return `${text.length}:${hash >>> 0}`;
}

export class EchoGuard {
  private open: string[] = [];

  /** Whether a report is still on its way back. */
  get pending(): boolean {
    return this.open.length > 0;
  }

  report(text: string): void {
    const next = fingerprint(text);
    // Marks alone changed: the text prop will not change, so nothing would settle the entry.
    if (this.open.at(-1) === next) return;
    this.open.push(next);
    if (this.open.length > MAX_OPEN_REPORTS) this.open.shift();
  }

  /**
   * Take in the value the owner renders. True: one of the editor's own, now back, and with it
   * everything reported before. The earliest match counts, so a text reported twice (typed,
   * deleted, typed) settles too little rather than too much. False: from outside.
   */
  settle(value: string): boolean {
    const index = this.open.indexOf(fingerprint(value));
    if (index < 0) {
      this.open = [];
      return false;
    }
    this.open.splice(0, index + 1);
    return true;
  }

  clear(): void {
    this.open = [];
  }
}

/** How long after the author's last change an editor checks that its text arrived. Shorter than
 * the autosave delay (800 ms), so a text that did not arrive is reported before it is saved. */
export const REPORT_AGAIN_MS = 500;

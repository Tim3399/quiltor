/** How long a visible page waits for a frame before one is stood in for, in milliseconds. */
const LATE_MS = 250;

/**
 * Animation frames for a page nobody sees, for as long as Paged.js paginates (T-459).
 *
 * Paged.js paces its queue with `requestAnimationFrame`, which it reads when its Previewer is
 * built (`this.tick = requestAnimationFrame` in its Queue). A hidden page gets no frames: the
 * desktop app's hidden print window then never finishes the book, measured on WebView2. While the
 * page is hidden, frames are stood in for by messages; timers would be slowed down to one a
 * second there. A visible page keeps its real frames.
 *
 * A window that nobody sees may also call its page visible and give it no frames all the same, or
 * be hidden only after the book was begun (T-336-F2). So every frame looks at the page anew, and
 * one that does not come in time is stood in for, and those after it, until a real one comes.
 *
 * `onLate` hears of each such case: a page that calls itself visible and got no frame.
 *
 * Install it right before `new Previewer()` and call what it returns once the preview is done.
 * Paged.js also chooses its `requestIdleCallback` when its module loads, falling back to the
 * `requestAnimationFrame` of that moment where there is none; that choice is out of reach here.
 */
export function framesWhileHidden(
  onLate: () => void = () => undefined,
  target: Window = window,
): () => void {
  const request = target.requestAnimationFrame;
  const cancel = target.cancelAnimationFrame;
  const channel = new MessageChannel();
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  let waiting: { id: number; run: FrameRequestCallback }[] = [];
  // Below zero, so that no id is taken for one of the page's own.
  let next = -1;
  let late = false;
  let over = false;
  channel.port1.onmessage = () => {
    const due = waiting;
    waiting = [];
    for (const entry of due) entry.run(performance.now());
  };
  target.requestAnimationFrame = (run: FrameRequestCallback) => {
    // Paged.js keeps this function after the book is done.
    if (over) return request.call(target, run);
    if (late || target.document.visibilityState === "hidden") {
      const id = next--;
      waiting.push({ id, run });
      channel.port2.postMessage(0);
      return id;
    }
    const id = request.call(target, (now) => {
      clearTimeout(timers.get(id));
      timers.delete(id);
      run(now);
    });
    timers.set(
      id,
      setTimeout(() => {
        timers.delete(id);
        cancel.call(target, id);
        late = true;
        onLate();
        request.call(target, () => {
          late = false;
        });
        run(performance.now());
      }, LATE_MS),
    );
    return id;
  };
  target.cancelAnimationFrame = (id: number) => {
    waiting = waiting.filter((entry) => entry.id !== id);
    clearTimeout(timers.get(id));
    timers.delete(id);
    if (id >= 0) cancel.call(target, id);
  };
  return () => {
    over = true;
    target.requestAnimationFrame = request;
    target.cancelAnimationFrame = cancel;
    for (const timer of timers.values()) clearTimeout(timer);
    channel.port1.close();
  };
}

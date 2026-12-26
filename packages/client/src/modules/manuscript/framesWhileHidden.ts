/**
 * Animation frames for a page nobody sees, for as long as Paged.js paginates (T-459).
 *
 * Paged.js paces its queue with `requestAnimationFrame`, which it reads when its Previewer is
 * built (`this.tick = requestAnimationFrame` in its Queue). A hidden page gets no frames: the
 * desktop app's hidden print window then never finishes the book, measured on WebView2. While the
 * page is hidden, frames are stood in for by messages; timers would be slowed down to one a
 * second there. A visible page keeps its real frames.
 *
 * Install it right before `new Previewer()` and call what it returns once the preview is done.
 * Paged.js also chooses its `requestIdleCallback` when its module loads, falling back to the
 * `requestAnimationFrame` of that moment where there is none; that choice is out of reach here.
 */
export function framesWhileHidden(target: Window = window): () => void {
  if (target.document.visibilityState !== "hidden") return () => undefined;
  const request = target.requestAnimationFrame;
  const cancel = target.cancelAnimationFrame;
  const channel = new MessageChannel();
  let waiting: { id: number; run: FrameRequestCallback }[] = [];
  let next = 1;
  channel.port1.onmessage = () => {
    const due = waiting;
    waiting = [];
    for (const entry of due) entry.run(performance.now());
  };
  target.requestAnimationFrame = (run: FrameRequestCallback) => {
    const id = next++;
    waiting.push({ id, run });
    channel.port2.postMessage(0);
    return id;
  };
  target.cancelAnimationFrame = (id: number) => {
    waiting = waiting.filter((entry) => entry.id !== id);
  };
  return () => {
    target.requestAnimationFrame = request;
    target.cancelAnimationFrame = cancel;
    channel.port1.close();
  };
}

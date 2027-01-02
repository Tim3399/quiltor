import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { keepInSight } from "./keepInSight";

let view: EditorView;
let frames: FrameRequestCallback[];
/** Lets `count` frames pass; only those asked for so far run in each. */
const pass = (count: number) => {
  for (let at = 0; at < count; at += 1) for (const frame of frames.splice(0)) frame(at);
};

beforeEach(() => {
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({ doc: "Kern\nLau" }),
  });
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => frames.push(frame));
  vi.stubGlobal("cancelAnimationFrame", () => frames.splice(0));
});
afterEach(() => {
  view.destroy();
  vi.unstubAllGlobals();
});

it("scrolls again when the place has gone out of sight, and then lets go", () => {
  const sight = [true, false, true];
  const scroll = vi.fn(() => EditorView.scrollIntoView(0));
  keepInSight(view, () => sight.shift() ?? true, scroll);
  // Long before the limit for a place that never comes into sight.
  pass(12);
  expect(scroll).toHaveBeenCalledTimes(1);
  expect(frames).toHaveLength(0);
});

it("leaves the page to the author as soon as they move it", () => {
  const scroll = vi.fn(() => EditorView.scrollIntoView(0));
  keepInSight(view, () => false, scroll);
  pass(1);
  expect(scroll).toHaveBeenCalledTimes(1);
  view.scrollDOM.dispatchEvent(new Event("wheel", { bubbles: true }));
  pass(5);
  expect(scroll).toHaveBeenCalledTimes(1);
});

it("gives up a place that cannot come into sight", () => {
  const scroll = vi.fn(() => EditorView.scrollIntoView(0));
  keepInSight(view, () => false, scroll);
  pass(100);
  expect(scroll.mock.calls.length).toBeLessThan(40);
  expect(frames).toHaveLength(0);
});

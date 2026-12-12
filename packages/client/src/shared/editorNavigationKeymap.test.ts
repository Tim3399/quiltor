import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { editorNavigationKeymap } from "./editorNavigationKeymap";

const views: EditorView[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

function editor(options: { readOnly?: boolean; at?: number } = {}) {
  const doc = Array.from({ length: 50 }, (_, index) => `Zeile ${index + 1}`).join("\n");
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      selection: EditorSelection.cursor(options.at ?? 20),
      extensions: [
        keymap.of(editorNavigationKeymap),
        EditorState.readOnly.of(options.readOnly ?? false),
        EditorView.editable.of(!options.readOnly),
      ],
    }),
  });
  views.push(view);
  return view;
}

function press(view: EditorView, key: string, modifiers: { ctrl?: boolean; shift?: boolean } = {}) {
  view.contentDOM.dispatchEvent(
    new KeyboardEvent("keydown", {
      key,
      ctrlKey: modifiers.ctrl ?? false,
      shiftKey: modifiers.shift ?? false,
      bubbles: true,
      cancelable: true,
    }),
  );
}

describe("editorNavigationKeymap", () => {
  it("takes Ctrl+End and Ctrl+Home to the ends of the document", () => {
    const view = editor();
    press(view, "End", { ctrl: true });
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
    expect(view.state.selection.main.empty).toBe(true);
    press(view, "Home", { ctrl: true });
    expect(view.state.selection.main.head).toBe(0);
  });

  it("extends the selection with Shift and keeps its anchor", () => {
    const view = editor({ at: 20 });
    press(view, "End", { ctrl: true, shift: true });
    expect(view.state.selection.main.anchor).toBe(20);
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
    press(view, "Home", { ctrl: true, shift: true });
    expect(view.state.selection.main.anchor).toBe(20);
    expect(view.state.selection.main.head).toBe(0);
  });

  it("keeps the goal column when Page Up stops at the start of the text", () => {
    const view = editor({ at: 12 });
    view.dispatch({
      selection: EditorSelection.create([EditorSelection.cursor(12, 0, undefined, 42)]),
    });
    press(view, "PageUp");
    expect(view.state.selection.main.head).toBe(0);
    expect(view.state.selection.main.goalColumn).toBe(42);
  });

  it("keeps the goal column when Page Down stops at the end of the text", () => {
    const view = editor();
    const at = view.state.doc.line(49).from + 2;
    view.dispatch({
      selection: EditorSelection.create([EditorSelection.cursor(at, 0, undefined, 42)]),
    });
    press(view, "PageDown");
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
    expect(view.state.selection.main.goalColumn).toBe(42);
  });

  it("works in a read-only view (a historical version)", () => {
    const view = editor({ readOnly: true });
    press(view, "End", { ctrl: true });
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
    press(view, "Home", { ctrl: true, shift: true });
    expect(view.state.selection.main.head).toBe(0);
    expect(view.state.doc.length).toBeGreaterThan(0);
  });

  it("changes nothing in the text", () => {
    const view = editor();
    const before = view.state.doc.toString();
    press(view, "End", { ctrl: true });
    press(view, "Home", { ctrl: true, shift: true });
    expect(view.state.doc.toString()).toBe(before);
  });

  it("binds only the moves it is for, and none of the keys the app and the editors use", () => {
    const keys = editorNavigationKeymap.flatMap((binding) => [binding.key, binding.mac]);
    expect(keys.filter(Boolean).sort()).toEqual(
      [
        "Mod-End",
        "Shift-Mod-End",
        "Mod-Home",
        "Shift-Mod-Home",
        "Mod-ArrowDown",
        "Shift-Mod-ArrowDown",
        "Mod-ArrowUp",
        "Shift-Mod-ArrowUp",
        "PageDown",
        "Shift-PageDown",
        "PageUp",
        "Shift-PageUp",
      ].sort(),
    );
    // Shortcuts the application (useApplicationShortcuts) and the editors take for themselves.
    const taken = ["Mod-a", "Mod-b", "Mod-i", "Mod-f", "Mod-k", "Mod-s", "Mod-z", "Tab", "Escape"];
    for (const key of taken) expect(keys).not.toContain(key);
  });
});

/**
 * A view with a layout, which jsdom has none of: rows of 30px, of which only those up to 10px
 * around the 200px shown are drawn. Past them every height is answered with the last line, as a
 * guess that goes too far (T-517).
 */
function laidOut(options: { measure: boolean; at: number }) {
  const ROW = 30;
  const doc = EditorState.create({
    doc: Array.from({ length: 100 }, () => "Kurz.").join("\n"),
  }).doc;
  const scroller = document.createElement("div");
  scroller.style.overflowY = "auto";
  const dom = scroller.appendChild(document.createElement("div"));
  document.body.append(scroller);
  Object.defineProperty(scroller, "clientHeight", { value: 200 });
  scroller.getBoundingClientRect = () => ({ top: 0, bottom: 200 }) as DOMRect;
  const top = (pos: number) => (doc.lineAt(pos).number - 1) * ROW;
  const at = (height: number) =>
    doc.line(Math.min(doc.lines, Math.max(1, Math.floor(height / ROW) + 1)));
  let drawn = { from: 0, to: 0 };
  const draw = () => {
    drawn = { from: at(scroller.scrollTop - 10).from, to: at(scroller.scrollTop + 210).to };
  };
  const inDrawn = (pos: number) => pos >= drawn.from && pos <= drawn.to;
  const view = {
    state: {
      doc,
      selection: { main: EditorSelection.cursor(doc.line(options.at).from, 1) },
    },
    dom,
    contentDOM: dom,
    scrollDOM: document.createElement("div"),
    defaultLineHeight: ROW,
    get documentTop() {
      return -scroller.scrollTop;
    },
    get viewport() {
      return drawn;
    },
    coordsAtPos: (pos: number) => {
      const y = top(pos) - scroller.scrollTop;
      return inDrawn(pos) ? { left: 0, right: 0, top: y, bottom: y + ROW } : null;
    },
    lineBlockAt: (pos: number) => ({ from: doc.lineAt(pos).from, top: top(pos) }),
    lineBlockAtHeight: (height: number) => {
      const line = at(height);
      return inDrawn(line.from) ? line : doc.line(height < top(drawn.from) ? 1 : doc.lines);
    },
    posAndSideAtCoords: ({ y }: { y: number }) => ({
      pos: view.lineBlockAtHeight(y + scroller.scrollTop).from,
      assoc: 1,
    }),
    moveVertically: (start: { head: number }, forward: boolean, distance: number) =>
      EditorSelection.cursor(
        view.lineBlockAtHeight(top(start.head) + (forward ? ROW + distance : -distance)).from,
        1,
        undefined,
        0,
      ),
    dispatch: (spec: { selection?: EditorSelection }) => {
      if (spec.selection) view.state.selection = { main: spec.selection.main };
    },
    ...(options.measure ? { measure: draw } : {}),
  };
  scroller.scrollTop = Math.max(0, (options.at - 1) * ROW - 100);
  draw();
  return {
    press: (key: string) => {
      const run = editorNavigationKeymap.find((binding) => binding.key === key)?.run;
      run?.(view as unknown as EditorView);
      return doc.lineAt(view.state.selection.main.head).number;
    },
    scroller,
  };
}

describe("a page into lines that are not drawn", () => {
  for (const measure of [true, false]) {
    for (const key of ["PageDown", "PageUp"]) {
      it(`${key} goes on, and never further than is shown, ${measure ? "with" : "without"} CodeMirror's layout pass`, () => {
        const { press } = laidOut({ measure, at: 50 });
        const landed = press(key);
        const lines = key === "PageDown" ? landed - 50 : 50 - landed;
        expect(lines).toBeGreaterThanOrEqual(1);
        expect(lines * 30).toBeLessThanOrEqual(200);
        // With it the step is a whole page: 200px less two lines of context.
        if (measure) expect(lines).toBeGreaterThanOrEqual(4);
      });
    }
  }

  it("takes back the scrolling where nothing can be measured", () => {
    const { press, scroller } = laidOut({ measure: false, at: 50 });
    const before = scroller.scrollTop;
    press("PageDown");
    expect(scroller.scrollTop).toBe(before);
  });
});

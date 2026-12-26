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
 * A view with a layout, which jsdom has none of: 200px are shown, and only the rows up to 10px
 * around them and the caret's own are drawn, as in CodeMirror. Past them every height is answered
 * with the last line, as a guess that goes too far (T-517). A row counts 30px until it is drawn,
 * then `height`. `margin` is what lies over the top of the text, as the search bar does.
 */
function laidOut(options: {
  measure: boolean;
  at: number;
  height?: (line: number) => number;
  margin?: number;
  anchor?: number;
  /** How far past the asked distance CodeMirror's vertical move reaches, as it does at a row's edge. */
  reach?: number;
}) {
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
  const heights = Array.from({ length: 100 }, () => ROW);
  const top = (pos: number) =>
    heights.slice(0, doc.lineAt(pos).number - 1).reduce((sum, height) => sum + height, 0);
  const at = (height: number) => {
    let line = 1;
    for (let sum = heights[0] as number; line < 100 && sum <= height; line++) {
      sum += heights[line] as number;
    }
    return doc.line(line);
  };
  let drawn = { from: 0, to: 0 };
  const draw = () => {
    drawn = { from: at(scroller.scrollTop - 10).from, to: at(scroller.scrollTop + 210).to };
    const last = doc.lineAt(drawn.to).number;
    for (let line = doc.lineAt(drawn.from).number; line <= last; line++) {
      heights[line - 1] = options.height?.(line) ?? ROW;
    }
  };
  const inDrawn = (pos: number) => pos >= drawn.from && pos <= drawn.to;
  const scrolls: { y: string; head: number; empty: boolean }[] = [];
  const view = {
    state: {
      doc,
      facet: () => [() => (options.margin ? { top: options.margin } : null)],
      selection: {
        main: options.anchor
          ? EditorSelection.range(doc.line(options.anchor).from, doc.line(options.at).from)
          : EditorSelection.cursor(doc.line(options.at).from, 1),
      },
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
      const row = heights[doc.lineAt(pos).number - 1] as number;
      return inDrawn(pos) || pos === view.state.selection.main.head
        ? { left: 0, right: 0, top: y, bottom: y + row }
        : null;
    },
    lineBlockAtHeight: (height: number) => {
      const line = at(height);
      return inDrawn(line.from) ? line : doc.line(height < top(drawn.from) ? 1 : doc.lines);
    },
    moveVertically: (start: { head: number }, forward: boolean, distance: number) => {
      const row = heights[doc.lineAt(start.head).number - 1] as number;
      const reach = options.reach ?? 0;
      const y = top(start.head) + (forward ? row + distance + reach : -distance - reach);
      return EditorSelection.cursor(view.lineBlockAtHeight(y).from, 1, undefined, 0);
    },
    dispatch: (spec: {
      selection?: EditorSelection;
      effects?: { value: { y: string; range: { head: number; empty: boolean } } };
    }) => {
      if (spec.selection) view.state.selection = { main: spec.selection.main };
      const scroll = spec.effects?.value;
      if (scroll) scrolls.push({ y: scroll.y, head: scroll.range.head, empty: scroll.range.empty });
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
    /** The pixels between the tops of two lines, with everything measured so far. */
    between: (a: number, b: number) => Math.abs(top(doc.line(a).from) - top(doc.line(b).from)),
    view,
    scroller,
    scrolls,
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

  for (const [key, edge] of [
    ["PageDown", "end"],
    ["PageUp", "start"],
  ] as const) {
    it(`${key} brings the caret in at the edge it comes from, and only the caret`, () => {
      for (const shift of ["", "Shift-"]) {
        // The selection shrinks: its other end lies where the caret is going.
        const { press, scrolls, view } = laidOut({
          measure: true,
          at: 50,
          ...(shift ? { anchor: key === "PageDown" ? 90 : 10 } : {}),
        });
        press(`${shift}${key}`);
        expect(scrolls).toEqual([{ y: edge, head: view.state.selection.main.head, empty: true }]);
      }
    });
  }

  it("brings back the row it started from when the caret was out of the picture", () => {
    for (const [key, edge, scrollTop] of [
      ["PageDown", "end", 1530],
      ["PageUp", "start", 1260],
    ] as const) {
      // The caret sits just outside the picture, and its target inside it.
      const { press, scrolls, view, scroller } = laidOut({ measure: true, at: 50 });
      scroller.scrollTop = scrollTop;
      (view as unknown as { measure: () => void }).measure();
      press(key);
      expect(scrolls.map((scroll) => scroll.y)).toEqual([edge]);
    }
  });

  it("does not land past the drawn lines, where the step is only guessed", () => {
    for (const key of ["PageUp", "PageDown"]) {
      const { press, view } = laidOut({ measure: false, at: 50, reach: 40 });
      press(key);
      const { head } = view.state.selection.main;
      expect(head, key).not.toBe(view.state.doc.line(50).from);
      // The caret's own line always has coordinates, so ask the drawn range itself.
      expect(
        head >= view.viewport.from && head <= view.viewport.to,
        `${key} lands on a drawn line`,
      ).toBe(true);
    }
  });

  it("scrolls on while rows of another height than guessed push the target out again", () => {
    const { press, between } = laidOut({ measure: true, at: 50, height: () => 14 });
    const landed = press("PageUp");
    expect(between(landed, 50)).toBeGreaterThanOrEqual(120);
    expect(between(landed, 50)).toBeLessThanOrEqual(200);
  });

  it("leaves out what the search bar covers", () => {
    const { press } = laidOut({ measure: true, at: 50, margin: 60 });
    expect(press("PageDown") - 50).toBeLessThanOrEqual(3);
  });

  it("takes a shorter step where a tall row would leave out text", () => {
    const { press, between } = laidOut({
      measure: true,
      at: 50,
      height: (line) => (line === 55 ? 170 : 30),
    });
    const landed = press("PageDown");
    // The last row shown before, line 53, is still there once the row it lands on is at the end.
    expect(between(53, landed + 1)).toBeLessThanOrEqual(200);
    expect(landed).toBeGreaterThan(50);
  });
});

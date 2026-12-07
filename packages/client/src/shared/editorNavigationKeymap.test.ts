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

import { EditorView } from "@codemirror/view";
import { act, cleanup, render } from "@testing-library/react";
import { createRef, type MutableRefObject } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ManuscriptEditor, type ManuscriptEditorHandle } from "./ManuscriptEditor";
import { requireValue } from "./TextWorkspace.testSupport";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** An editor whose text its owner replaces, as an undo, a redo or another writer does. */
function owned(value: string) {
  const editorRef =
    createRef<ManuscriptEditorHandle>() as MutableRefObject<ManuscriptEditorHandle | null>;
  let epoch = 0;
  const editor = (text: string, readOnly = false) => (
    <ManuscriptEditor
      value={text}
      epoch={epoch}
      readOnly={readOnly}
      label="Kapiteltext"
      placeholder=""
      vocabulary={[]}
      editorRef={editorRef}
      onChange={() => undefined}
      onSelection={() => undefined}
    />
  );
  const rendered = render(editor(value));
  const view = requireValue(
    EditorView.findFromDOM(
      requireValue(rendered.container.querySelector<HTMLElement>(".cm-editor")),
    ),
  );
  return {
    view,
    select: (anchor: number, head = anchor) =>
      act(() => view.dispatch({ selection: { anchor, head } })),
    replaceBy: (text: string, readOnly = false) => {
      epoch += 1;
      rendered.rerender(editor(text, readOnly));
    },
    selection: () => {
      const { anchor, head } = view.state.selection.main;
      return [anchor, head];
    },
  };
}

describe("The caret when the text comes from outside (T-455)", () => {
  it.each([
    ["undone typing", "Der alte Hafen", 9, "Der Hafen", 4],
    ["typing done again", "Der Hafen", 4, "Der alte Hafen", 9],
    ["an undone deletion", "Der Hafen", 4, "Der alte Hafen", 9],
    ["an undone replacement", "Der uralte Hafen", 10, "Der neue Hafen", 8],
    ["a replacement done again", "Der neue Hafen", 8, "Der uralte Hafen", 10],
    ["undone typing of what stands there already", "ja ja ja ja", 6, "ja ja ja", 3],
    ["an undone emoji", "Ah 😀😃 oh", 7, "Ah 😀 oh", 5],
    ["a change further back", "Der alte Hafen", 14, "Der Hafen", 9],
    ["nothing, for a change further on,", "Der alte Hafen", 2, "Der Hafen", 2],
    ["nothing, inside a passage that becomes another,", "Der alte Hafen", 6, "Der kleine Hafen", 6],
  ])("follows %s", (_what, from, caret, to, expected) => {
    const editor = owned(from);
    editor.select(caret);
    editor.replaceBy(to);
    expect(editor.view.state.doc.toString()).toBe(to);
    expect(editor.selection()).toEqual([expected, expected]);
  });

  it("keeps a selection on its words, in its direction", () => {
    const editor = owned("Der alte Hafen liegt still");
    editor.select(14, 9);
    editor.replaceBy("Der Hafen liegt still");
    expect(editor.selection()).toEqual([9, 4]);
  });

  it("does not select the words that come back beside a selection", () => {
    const editor = owned("Der Hafen");
    editor.select(4, 9);
    editor.replaceBy("Der Hafen liegt still");
    expect(editor.selection()).toEqual([4, 9]);
  });

  it("stays in its paragraph when the text changes before and behind it", () => {
    const lines = (word: string) =>
      Array.from({ length: 40 }, (_, at) => `Zeile ${at} liegt ${word} am Wasser.`).join("\n");
    const editor = owned(lines("ganz und gar still"));
    editor.select(lines("ganz und gar still").indexOf("Zeile 10") + 8);
    editor.replaceBy(lines("still"));
    expect(editor.selection()[1]).toBe(lines("still").indexOf("Zeile 10") + 8);
  });

  it("keeps its number in a historical version, and comes back where it stood", () => {
    const editor = owned("Der alte Hafen");
    editor.select(8);
    editor.replaceBy("Der Hafen", true);
    expect(editor.selection()).toEqual([8, 8]);
    editor.replaceBy("Der alte Hafen");
    expect(editor.selection()).toEqual([8, 8]);
    editor.replaceBy("Der Hafen");
    expect(editor.selection()).toEqual([3, 3]);
  });

  it("does not break off a composition elsewhere in the text", () => {
    const editor = owned("Der alte Hafen");
    editor.view.focus();
    editor.select(14);
    const line = requireValue(editor.view.contentDOM.querySelector(".cm-line")?.firstChild);
    editor.view.contentDOM.dispatchEvent(new CompositionEvent("compositionstart", { data: "" }));
    const update = vi.spyOn(editor.view, "update");
    editor.replaceBy("Der Hafen");
    expect(editor.view.compositionStarted).toBe(true);
    expect(update.mock.calls[0]?.[0].some((transaction) => transaction.selection)).toBe(false);
    expect(editor.selection()).toEqual([9, 9]);
    expect(line.isConnected).toBe(true);
  });
});

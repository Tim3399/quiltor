import { EditorView } from "@codemirror/view";
import { act, cleanup, render } from "@testing-library/react";
import { type ComponentProps, createRef, type MutableRefObject, useLayoutEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REPORT_AGAIN_MS } from "../../shared/echoGuard";
import { ManuscriptEditor, type ManuscriptEditorHandle } from "./ManuscriptEditor";
import type { TextMark } from "./model";
import { requireValue } from "./TextWorkspace.testSupport";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

type Props = ComponentProps<typeof ManuscriptEditor>;

/** An editor whose owner answers only when the test renders it again. */
function lateOwner(start: Partial<Props> = {}) {
  const onChange = vi.fn<Props["onChange"]>();
  const editorRef =
    createRef<ManuscriptEditorHandle>() as MutableRefObject<ManuscriptEditorHandle | null>;
  let props: Props = {
    value: "Hallo Welt",
    label: "Kapiteltext",
    placeholder: "",
    vocabulary: [],
    editorRef,
    onChange,
    onSelection: () => undefined,
    ...start,
  };
  const rendered = render(<ManuscriptEditor {...props} />);
  const view = () =>
    requireValue(
      EditorView.findFromDOM(
        requireValue(rendered.container.querySelector<HTMLElement>(".cm-editor")),
      ),
    );
  return {
    ...rendered,
    onChange,
    view,
    text: () => view().state.doc.toString(),
    head: () => view().state.selection.main.head,
    type: (insert: string, at = view().state.selection.main.head) =>
      act(() =>
        view().dispatch({
          changes: { from: at, insert },
          selection: { anchor: at + insert.length },
          userEvent: "input.type",
        }),
      ),
    remove: (from: number, to: number) =>
      act(() => view().dispatch({ changes: { from, to }, userEvent: "delete.backward" })),
    answer: (next: Partial<Props>) => {
      props = { ...props, ...next };
      rendered.rerender(<ManuscriptEditor {...props} />);
    },
  };
}

describe("ManuscriptEditor with an owner that answers late (T-454)", () => {
  it("keeps the newer text and the cursor when an older own text comes back", () => {
    const editor = lateOwner();
    editor.type("a", 10);
    editor.type("b");
    editor.answer({ value: "Hallo Welta" });
    expect(editor.text()).toBe("Hallo Weltab");
    expect(editor.head()).toBe(12);
    editor.type("c");
    editor.answer({ value: "Hallo Weltab" });
    editor.answer({ value: "Hallo Weltabc" });
    expect(editor.text()).toBe("Hallo Weltabc");
    expect(editor.head()).toBe(13);
  });

  it("skips texts the owner never rendered", () => {
    const editor = lateOwner();
    editor.type("a", 10);
    editor.type("b");
    editor.type("c");
    editor.answer({ value: "Hallo Weltab" });
    expect(editor.text()).toBe("Hallo Weltabc");
    editor.answer({ value: "Hallo Weltabc" });
    editor.answer({ value: "Von außen" });
    expect(editor.text()).toBe("Von außen");
  });

  it("takes a text typed, deleted and typed again for the earlier one first", () => {
    const editor = lateOwner();
    editor.type("a", 10);
    editor.remove(10, 11);
    editor.type("a", 10);
    editor.answer({ value: "Hallo Welta" });
    editor.answer({ value: "Hallo Welt" });
    expect(editor.text()).toBe("Hallo Welta");
  });

  it("shows a text from outside even while own reports are open", () => {
    const editor = lateOwner();
    editor.type("a", 10);
    editor.answer({ value: "Von außen" });
    expect(editor.text()).toBe("Von außen");
  });

  it("follows a new epoch to a text it has just reported itself", () => {
    const editor = lateOwner();
    editor.type("a", 10);
    editor.type("b");
    // Undo before the second key was ever rendered.
    editor.answer({ value: "Hallo Welta", epoch: 1 });
    expect(editor.text()).toBe("Hallo Welta");
  });

  it("follows a new epoch whose text is the one rendered before", () => {
    const editor = lateOwner();
    editor.type("a", 10);
    editor.answer({ epoch: 1 });
    expect(editor.text()).toBe("Hallo Welt");
  });

  it("takes the owner's ranges again after an epoch that made open reports void", () => {
    const editor = lateOwner();
    editor.type("a", 10);
    editor.type("b");
    editor.answer({ epoch: 1 });
    editor.answer({ marks: [{ kind: "bold", from: 0, to: 5 }] });
    editor.type("!", 10);
    expect(requireValue(editor.onChange.mock.lastCall)[2]).toEqual([
      { kind: "bold", from: 0, to: 5 },
    ]);
  });

  it("carries bold and mentions on from its own newer text, not from the older one", () => {
    const bold = (from: number, to: number): TextMark[] => [{ kind: "bold", from, to }];
    const mention = (from: number) => [
      {
        id: "m",
        elementId: "w",
        from,
        to: from + 4,
        surface: "Welt",
        source: "helper" as const,
        confidence: 1,
      },
    ];
    const editor = lateOwner({ marks: bold(6, 10), mentions: mention(6) });
    editor.type("X", 0);
    editor.type("Y");
    editor.answer({ value: "XHallo Welt", marks: bold(7, 11), mentions: mention(7) });
    expect(editor.container.querySelector(".text-bold")).toHaveTextContent("Welt");
    expect(editor.container.querySelector(".entity-mention")).toHaveTextContent("Welt");
    editor.type("Z");
    const [text, mentions, marks] = requireValue(editor.onChange.mock.lastCall);
    expect(text).toBe("XYZHallo Welt");
    expect(marks.map((mark) => text.slice(mark.from, mark.to))).toEqual(["Welt"]);
    expect(mentions.map((item) => text.slice(item.from, item.to))).toEqual(["Welt"]);
    // Once everything is back, the owner's ranges count again.
    editor.answer({ value: text, marks: [], mentions: [] });
    expect(editor.container.querySelector(".text-bold")).toBeNull();
    editor.type("!");
    expect(requireValue(editor.onChange.mock.lastCall)[2]).toEqual([]);
  });

  it("takes the ranges of a text from outside", () => {
    const editor = lateOwner();
    editor.type("a", 10);
    editor.answer({ value: "Von außen", marks: [{ kind: "bold", from: 0, to: 3 }] });
    expect(editor.container.querySelector(".text-bold")).toHaveTextContent("Von");
    editor.type("!", 9);
    expect(requireValue(editor.onChange.mock.lastCall)[2]).toEqual([
      { kind: "bold", from: 0, to: 3 },
    ]);
  });

  it("ends with the owner's text when a key falls between a value from outside and its showing", () => {
    const editorRef =
      createRef<ManuscriptEditorHandle>() as MutableRefObject<ManuscriptEditorHandle | null>;
    const reports: string[] = [];
    // Types in the layout phase of the commit, before the passive effect shows the value.
    function Key({ value }: { value: string }) {
      useLayoutEffect(() => {
        if (value === "Von außen") editorRef.current?.insert("x");
      }, [value]);
      return null;
    }
    const owner = (value: string) => (
      <>
        <ManuscriptEditor
          value={value}
          label="Kapiteltext"
          placeholder=""
          vocabulary={[]}
          editorRef={editorRef}
          onChange={(text) => reports.push(text)}
          onSelection={() => undefined}
        />
        <Key value={value} />
      </>
    );
    const rendered = render(owner("Hallo Welt"));
    rendered.rerender(owner("Von außen"));
    const last = requireValue(reports.at(-1));
    rendered.rerender(owner(last));
    const view = requireValue(
      EditorView.findFromDOM(
        requireValue(rendered.container.querySelector<HTMLElement>(".cm-editor")),
      ),
    );
    expect(view.state.doc.toString()).toBe(last);
  });

  it("reports once more when its text has not come back, once per pause", () => {
    vi.useFakeTimers();
    const editor = lateOwner();
    editor.type("a", 10);
    editor.type("b");
    expect(editor.onChange).toHaveBeenCalledTimes(2);
    act(() => void vi.advanceTimersByTime(REPORT_AGAIN_MS - 1));
    expect(editor.onChange).toHaveBeenCalledTimes(2);
    act(() => void vi.advanceTimersByTime(1));
    expect(editor.onChange).toHaveBeenLastCalledWith("Hallo Weltab", [], [], true);
    act(() => void vi.advanceTimersByTime(60_000));
    expect(editor.onChange).toHaveBeenCalledTimes(3);
  });

  it("reports nothing again once its text is back", () => {
    vi.useFakeTimers();
    const editor = lateOwner();
    editor.type("a", 10);
    editor.answer({ value: "Hallo Welta" });
    act(() => void vi.advanceTimersByTime(60_000));
    expect(editor.onChange).toHaveBeenCalledTimes(1);
  });

  it("settles a text typed and deleted between two renders", () => {
    vi.useFakeTimers();
    const editor = lateOwner();
    editor.type("a", 10);
    editor.remove(10, 11);
    act(() => void vi.advanceTimersByTime(60_000));
    expect(editor.onChange).toHaveBeenCalledTimes(2);
    editor.answer({ marks: [{ kind: "bold", from: 0, to: 5 }] });
    editor.type("!", 10);
    expect(requireValue(editor.onChange.mock.lastCall)[2]).toEqual([
      { kind: "bold", from: 0, to: 5 },
    ]);
  });

  it("settles what a repeated report left open of a text reported twice", () => {
    vi.useFakeTimers();
    const editor = lateOwner({ value: "" });
    editor.type("b", 0);
    editor.type("b");
    editor.remove(1, 2);
    // The owner missed all of it and gets the text once more.
    act(() => void vi.advanceTimersByTime(REPORT_AGAIN_MS));
    expect(editor.onChange).toHaveBeenCalledTimes(4);
    editor.answer({ value: "b" });
    act(() => void vi.advanceTimersByTime(60_000));
    expect(editor.onChange).toHaveBeenCalledTimes(4);
    editor.answer({ marks: [{ kind: "bold", from: 0, to: 1 }] });
    editor.type("!", 1);
    expect(requireValue(editor.onChange.mock.lastCall)[2]).toEqual([
      { kind: "bold", from: 0, to: 1 },
    ]);
  });

  it.each([
    [
      "issues",
      { issues: [{ id: "i", from: 10, to: 14 }] as unknown as Props["issues"] },
      ".writing-issue",
    ],
    ["a held selection", { held: { from: 10, to: 14 } }, ".held-selection"],
  ])("goes on after %s behind the end of a shorter text", (_, props, drawn) => {
    const editor = lateOwner({ value: "kurz" });
    editor.answer(props);
    editor.type("x", 4);
    editor.remove(0, 1);
    expect(editor.text()).toBe("urzx");
    expect(editor.container.querySelector(drawn)).toBeNull();
  });

  it("reports an open text when it goes away, and nothing when none is open", () => {
    const editor = lateOwner();
    editor.type("a", 10);
    editor.unmount();
    expect(editor.onChange).toHaveBeenLastCalledWith("Hallo Welta", [], [], true);
    const quiet = lateOwner();
    quiet.type("a", 10);
    quiet.answer({ value: "Hallo Welta" });
    quiet.unmount();
    expect(quiet.onChange).toHaveBeenCalledTimes(1);
  });

  it("reports the live text to the live owner when a version opens over an open report", () => {
    vi.useFakeTimers();
    const marks: TextMark[] = [{ kind: "bold", from: 0, to: 5 }];
    const editor = lateOwner({ marks });
    editor.type("a", 10);
    const reading = vi.fn();
    editor.answer({ value: "Alte Fassung", marks: [], readOnly: true, onChange: reading });
    expect(editor.onChange).toHaveBeenLastCalledWith("Hallo Welta", [], marks, true);
    expect(editor.text()).toBe("Alte Fassung");
    act(() => void vi.advanceTimersByTime(60_000));
    expect(reading).not.toHaveBeenCalled();
    editor.answer({ value: "Hallo Welta", marks, readOnly: false, onChange: editor.onChange });
    expect(editor.text()).toBe("Hallo Welta");
  });

  it("shows the owner's text in a view made anew over an open report", () => {
    const editor = lateOwner();
    editor.type("a", 10);
    editor.answer({ label: "Chapter text" });
    editor.answer({ value: "Hallo Welta" });
    expect(editor.text()).toBe("Hallo Welta");
  });
});

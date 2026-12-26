import { EditorView } from "@codemirror/view";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import type { NoteMark } from "../../shared";
import { REPORT_AGAIN_MS } from "../../shared/echoGuard";
import { NoteReferenceProvider } from "./NoteReferenceContext";
import { ReferenceTextEditor } from "./ReferenceTextEditor";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

type Change = (value: string, references: unknown[], marks: NoteMark[]) => void;

/** One or two note editors on one value, whose owner answers only when the test renders again. */
function lateOwner(count = 1) {
  const onChange = vi.fn<Change>();
  const tree = (value: string, marks: NoteMark[]) => (
    <I18nProvider>
      <NoteReferenceProvider candidates={[]} onOpenReference={() => undefined}>
        {Array.from({ length: count }, (_, index) => (
          <ReferenceTextEditor
            // biome-ignore lint/suspicious/noArrayIndexKey: a fixed number of editors
            key={index}
            label={`Notiz ${index}`}
            ariaLabel={`Notiz ${index}`}
            value={value}
            references={[]}
            marks={marks}
            candidates={[]}
            onOpenReference={() => undefined}
            onChange={onChange as never}
          />
        ))}
      </NoteReferenceProvider>
    </I18nProvider>
  );
  const bold: NoteMark[] = [{ kind: "bold", from: 6, to: 10 }];
  const rendered = render(tree("Hallo Welt", bold));
  const view = (index = 0) => {
    const root = rendered.container.querySelectorAll<HTMLElement>(".cm-editor")[index];
    const found = EditorView.findFromDOM(root);
    if (!found) throw new Error("CodeMirror view missing");
    return found;
  };
  return {
    onChange,
    view,
    text: (index = 0) => view(index).state.doc.toString(),
    bold: () => rendered.container.querySelector(".note-mark--bold")?.textContent,
    type: (insert: string, at: number) =>
      act(() =>
        view().dispatch({
          changes: { from: at, insert },
          selection: { anchor: at + insert.length },
          userEvent: "input.type",
        }),
      ),
    remove: (from: number, to: number) => act(() => view().dispatch({ changes: { from, to } })),
    answer: (value: string, marks: NoteMark[]) => rendered.rerender(tree(value, marks)),
  };
}

describe("a note whose owner answers late (T-454)", () => {
  it("keeps the newer text, the cursor and the marks when an older own text comes back", () => {
    const note = lateOwner();
    note.type("X", 0);
    note.type("Y", 1);
    note.answer("XHallo Welt", [{ kind: "bold", from: 7, to: 11 }]);
    expect(note.text()).toBe("XYHallo Welt");
    expect(note.view().state.selection.main.head).toBe(2);
    expect(note.bold()).toBe("Welt");
    note.type("Z", 2);
    const [text, , marks] = note.onChange.mock.lastCall ?? ["", [], []];
    expect(text).toBe("XYZHallo Welt");
    expect(marks.map((mark) => text.slice(mark.from, mark.to))).toEqual(["Welt"]);
    note.answer(text, []);
    expect(note.bold()).toBeUndefined();
  });

  it("shows a text from outside, also over an open report", () => {
    const note = lateOwner();
    note.type("X", 0);
    note.answer("Von außen", []);
    expect(note.text()).toBe("Von außen");
  });

  it("shows in a second editor on the same note what the first one typed", () => {
    const note = lateOwner(2);
    note.type("X", 0);
    note.type("Y", 1);
    note.answer("XHallo Welt", []);
    expect(note.text(1)).toBe("XHallo Welt");
    note.answer("XYHallo Welt", []);
    expect(note.text(0)).toBe("XYHallo Welt");
    expect(note.text(1)).toBe("XYHallo Welt");
  });

  it("reports once more when its text has not come back, and not when it has", () => {
    vi.useFakeTimers();
    const note = lateOwner();
    note.type("X", 0);
    act(() => void vi.advanceTimersByTime(REPORT_AGAIN_MS));
    expect(note.onChange).toHaveBeenCalledTimes(2);
    expect(note.onChange.mock.lastCall?.[0]).toBe("XHallo Welt");
    act(() => void vi.advanceTimersByTime(60_000));
    expect(note.onChange).toHaveBeenCalledTimes(2);
    note.answer("XHallo Welt", []);
    note.type("Y", 1);
    note.answer("XYHallo Welt", []);
    act(() => void vi.advanceTimersByTime(60_000));
    expect(note.onChange).toHaveBeenCalledTimes(3);
  });

  it("settles what a repeated report left open of a text reported twice", () => {
    vi.useFakeTimers();
    const note = lateOwner();
    note.type("b", 10);
    note.type("b", 11);
    note.remove(11, 12);
    act(() => void vi.advanceTimersByTime(REPORT_AGAIN_MS));
    expect(note.onChange).toHaveBeenCalledTimes(4);
    note.answer("Hallo Weltb", []);
    expect(note.bold()).toBe("Welt");
    act(() => void vi.advanceTimersByTime(60_000));
    expect(note.onChange).toHaveBeenCalledTimes(4);
    expect(note.bold()).toBeUndefined();
  });

  it("takes the owner's marks again after a text was typed and deleted between two renders", () => {
    vi.useFakeTimers();
    const note = lateOwner();
    note.type("X", 10);
    note.remove(10, 11);
    note.answer("Hallo Welt", []);
    act(() => void vi.advanceTimersByTime(REPORT_AGAIN_MS));
    expect(note.bold()).toBeUndefined();
  });
});

import { EditorView } from "@codemirror/view";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { figures, manuscript, renderWritingAid } from "./TextWorkspace.testSupport";

// 10 words and 13 syllables, then a paragraph too short to say anything about.
const body = "Der alte Hund läuft heute sehr langsam durch den Wald.\nKurz.";

function open(inspectorOpen: boolean) {
  const view = renderWritingAid({
    manuscript: { ...manuscript, chapters: [{ id: "c1", title: "Prolog", body, note: "" }] },
    figures,
    onChange: vi.fn(),
    focus: false,
    onFocus: vi.fn(),
    viewportMode: "wide",
    inspectorOpen,
  });
  return { view, rendered: within(view.container) };
}

const bars = (container: HTMLElement) =>
  Array.from(container.querySelectorAll(".readability-bar"), (bar) => [
    bar.getAttribute("title"),
    bar.classList.contains("is-easy"),
  ]);

describe("readability at the edge of the text", () => {
  it("stands only while the style tab is open", async () => {
    const { view, rendered } = open(true);
    expect(bars(view.container)).toEqual([]);
    fireEvent.click(await rendered.findByRole("tab", { name: "Stil" }));
    await waitFor(() => expect(bars(view.container)).toEqual([["leicht zu lesen", true]]));
    fireEvent.click(rendered.getByRole("tab", { name: "Grammatik" }));
    await waitFor(() => expect(bars(view.container)).toEqual([]));
  });

  it("follows the text while it is typed", async () => {
    const { view, rendered } = open(true);
    fireEvent.click(await rendered.findByRole("tab", { name: "Stil" }));
    await waitFor(() => expect(bars(view.container)).toHaveLength(1));
    const content = view.container.querySelector<HTMLElement>(".cm-content");
    const editor = content && EditorView.findFromDOM(content);
    if (!editor) throw new Error("no editor");
    const end = editor.state.doc.length;
    act(() => {
      editor.dispatch({
        changes: { from: end, insert: " Er ging und sie kam und er blieb noch da." },
      });
    });
    expect(bars(view.container)).toHaveLength(2);
  });

  it("gives the chapter its value in the details, with a sentence about it", () => {
    const { rendered } = open(true);
    fireEvent.click(rendered.getByRole("radio", { name: "Kapitel" }));
    // 11 words, 2 sentences, 14 syllables: 180 − 5.5 − 58.5 × 14/11 = 100.
    expect(rendered.getByText("Lesbarkeit").nextElementSibling?.textContent).toBe(
      "100 · leicht zu lesen",
    );
    expect(rendered.getByText(/je höher, desto leichter/)).toBeTruthy();
  });
});

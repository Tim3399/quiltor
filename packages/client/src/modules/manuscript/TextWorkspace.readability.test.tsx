import { EditorView } from "@codemirror/view";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TextWorkspace } from "./TextWorkspace";
import {
  figures,
  historyApi,
  manuscript,
  renderWritingAid,
  TestProviders,
} from "./TextWorkspace.testSupport";

const counted = vi.hoisted(() => vi.fn());
vi.mock("./readability", async (importActual) => {
  const actual = await importActual<typeof import("./readability")>();
  // The editor's reader, with its counting watched.
  return {
    ...actual,
    editorReadability: actual.createReadability((paragraph) => {
      counted(paragraph);
      return actual.countParagraph(paragraph);
    }),
  };
});

// 10 words and 13 syllables, then a paragraph too short to say anything about.
const body = "Der alte Hund läuft heute sehr langsam durch den Wald.\nKurz.";

function open({ text = body } = {}) {
  const props = {
    manuscript: {
      ...manuscript,
      chapters: [
        { id: "c1", title: "Prolog", body: text, note: "" },
        { id: "c2", title: "Danach", body: "Kurz.", note: "" },
      ],
    },
    figures,
    onChange: vi.fn(),
    focus: false,
    onFocus: vi.fn(),
    viewportMode: "wide" as const,
    inspectorOpen: true,
  };
  const view = renderWritingAid(props);
  const setFocus = (focus: boolean) =>
    view.rerender(
      <TestProviders>
        <TextWorkspace {...props} focus={focus} />
      </TestProviders>,
    );
  return { view, rendered: within(view.container), setFocus };
}

async function openStyle(options?: Parameters<typeof open>[0]) {
  const opened = open(options);
  fireEvent.click(await opened.rendered.findByRole("tab", { name: "Stil" }));
  await waitFor(() => expect(bars(opened.view.container)).toHaveLength(1));
  return opened;
}

function editorOf(container: HTMLElement) {
  const content = container.querySelector<HTMLElement>(".cm-content");
  const editor = content && EditorView.findFromDOM(content);
  if (!editor) throw new Error("no editor");
  return editor;
}

const bars = (container: HTMLElement) =>
  Array.from(container.querySelectorAll(".has-readability"), (bar) => [
    bar.getAttribute("aria-description"),
    bar.classList.contains("is-easy"),
  ]);

describe("readability at the edge of the text", () => {
  it("stands only while the style tab is open", async () => {
    const { view, rendered } = open();
    expect(bars(view.container)).toEqual([]);
    fireEvent.click(await rendered.findByRole("tab", { name: "Stil" }));
    await waitFor(() =>
      expect(bars(view.container)).toEqual([["Lesbarkeit: leicht zu lesen", true]]),
    );
    fireEvent.click(rendered.getByRole("tab", { name: "Grammatik" }));
    await waitFor(() => expect(bars(view.container)).toEqual([]));
  });

  it("follows the text while it is typed, and back with undo", async () => {
    const { view } = await openStyle();
    const editor = editorOf(view.container);
    act(() => {
      editor.dispatch({
        changes: {
          from: editor.state.doc.length,
          insert: " Er ging und sie kam und er blieb noch da.",
        },
      });
    });
    expect(bars(view.container)).toHaveLength(2);
    act(() => {
      editor.dispatch({ changes: { from: body.length, to: editor.state.doc.length } });
    });
    expect(bars(view.container)).toHaveLength(1);
  });

  it("counts one paragraph for one key press in a chapter of 5,000 words", async () => {
    const text = Array.from(
      { length: 100 },
      (_, at) => `${"Das Wort steht hier. ".repeat(12)}Nummer ${at}.`,
    ).join("\n");
    const { view, rendered } = open({ text });
    counted.mockClear();
    fireEvent.click(await rendered.findByRole("tab", { name: "Stil" }));
    await waitFor(() => expect(counted).toHaveBeenCalledTimes(100));
    counted.mockClear();
    const editor = editorOf(view.container);
    act(() => {
      editor.dispatch({ changes: { from: editor.state.doc.length, insert: "N" } });
    });
    expect(counted).toHaveBeenCalledTimes(1);
  });

  it("goes with another chapter, which has none of its own", async () => {
    const { view, rendered } = await openStyle();
    fireEvent.click(rendered.getByRole("button", { name: /^2 Danach/ }));
    await waitFor(() => expect(bars(view.container)).toEqual([]));
  });

  it("goes in focus mode and is back after it", async () => {
    const { view, setFocus } = await openStyle();
    setFocus(true);
    await waitFor(() => expect(bars(view.container)).toEqual([]));
    setFocus(false);
    await waitFor(() => expect(bars(view.container)).toHaveLength(1));
  });

  it("is not shown on an old version", async () => {
    vi.spyOn(historyApi, "log").mockResolvedValue({
      ok: true,
      commits: [{ hash: "old", shortHash: "old", date: "2026-02-01", subject: "Alt" }],
    });
    const record = { available: true, exists: true, text: body, marks: [] };
    vi.spyOn(historyApi, "chapterComparison").mockResolvedValue({
      ok: true,
      selected: record,
      previous: record,
    });
    const { view, rendered } = await openStyle();
    fireEvent.click(rendered.getByRole("button", { name: "Weitere Aktionen" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Versionen" }));
    await waitFor(() => expect(bars(view.container)).toEqual([]));
  });

  it("explains the three lines in the style tab, without a pointer", async () => {
    const { rendered } = await openStyle();
    const legend = rendered.getByText("Lesbarkeit am Rand").parentElement;
    expect(
      Array.from(legend?.querySelectorAll("li") ?? [], (item) => [
        item.textContent,
        item.querySelector(".readability-form")?.classList.item(1),
      ]),
    ).toEqual([
      ["leicht zu lesen", "is-easy"],
      ["etwas anspruchsvoller", "is-medium"],
      ["schwer zu lesen", "is-hard"],
    ]);
  });

  it("gives the chapter its value in the details, with a sentence about it", () => {
    const { rendered } = open();
    fireEvent.click(rendered.getByRole("radio", { name: "Kapitel" }));
    // 11 words, 2 sentences, 14 syllables: 180 − 5.5 − 58.5 × 14/11 = 100.
    expect(rendered.getByText("Lesbarkeit").nextElementSibling?.textContent).toBe(
      "100 · leicht zu lesen",
    );
    expect(rendered.getByText(/je höher, desto leichter/)).toBeTruthy();
  });
});

import { EditorView } from "@codemirror/view";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { Suspense, useEffect } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { loadTextWorkspace, type Manuscript } from "../../modules/manuscript";
import { createDefaultStoryboardState } from "../../modules/storyboard";
import { useHistoryState } from "./useHistoryState";
import { WorkspaceSurface } from "./WorkspaceSurface";

const actions = { change: vi.fn(), undo: vi.fn(), redo: vi.fn(), canUndo: false, canRedo: false };
const start: Manuscript = {
  chapters: [
    { id: "c1", title: "Prolog", body: "Der Morgen", note: "Notiz" },
    { id: "c2", title: "Am Hafen", body: "Hallo Welt", note: "" },
  ],
};

beforeAll(async () => {
  // Wide enough for the inspector, which holds the chapter note.
  window.innerWidth = 1400;
  await loadTextWorkspace();
});
afterEach(cleanup);

let history: ReturnType<typeof useHistoryState<Manuscript>>;

function Harness({ chapter = "c1" }: { chapter?: string }) {
  const manuscriptHistory = useHistoryState<Manuscript>();
  const { load } = manuscriptHistory;
  useEffect(() => load(start), [load]);
  useEffect(() => {
    history = manuscriptHistory;
  });
  if (!manuscriptHistory.value) return null;
  return (
    <I18nProvider>
      <Suspense fallback={null}>
        <WorkspaceSurface
          worldId="welt"
          worldTitle="Testwelt"
          workspace="text"
          manuscript={manuscriptHistory.value}
          figures={{ nodes: [], edges: [] }}
          storyboards={createDefaultStoryboardState()}
          orphanedMentions={0}
          manuscriptHistory={manuscriptHistory}
          figureHistory={actions}
          storyboardHistory={actions}
          referenceCandidates={[]}
          onFiguresChange={vi.fn()}
          target={null}
          onNavigate={vi.fn()}
          focus={false}
          onFocus={vi.fn()}
          onSave={async () => {}}
          currentChapterId={chapter}
          onCurrentChapterId={vi.fn()}
        />
      </Suspense>
    </I18nProvider>
  );
}

function viewOf(element: Element | null | undefined) {
  const root = element?.closest<HTMLElement>(".cm-editor");
  const view = root && EditorView.findFromDOM(root);
  if (!view) throw new Error("CodeMirror view missing");
  return view;
}
const textView = async () => viewOf(await screen.findByLabelText("Kapiteltext"));
const noteView = () => viewOf(document.querySelector(".note-editor .cm-content"));
const append = (view: EditorView, insert: string) =>
  view.dispatch({
    changes: { from: view.state.doc.length, insert },
    userEvent: "input.type",
  });
const chapter = (id: string) => history.value?.chapters.find((item) => item.id === id);

describe("the manuscript behind an editor that is rendered late (T-454)", () => {
  it("keeps a text and a note changed between two renders", async () => {
    const screenView = render(<Harness />);
    const text = await textView();
    const note = noteView();
    act(() => {
      append(text, " kam");
      append(note, " dazu");
    });
    expect(chapter("c1")).toMatchObject({ body: "Der Morgen kam", note: "Notiz dazu" });
    expect(text.state.doc.toString()).toBe("Der Morgen kam");
    screenView.unmount();
  });

  it("keeps a text typed in the same moment as a chapter is added", async () => {
    render(<Harness />);
    const text = await textView();
    act(() => {
      append(text, " kam");
      fireEvent.click(screen.getAllByRole("button", { name: /Neues Kapitel|Kapitel anlegen/ })[0]);
    });
    expect(history.value?.chapters).toHaveLength(3);
    expect(chapter("c1")?.body).toBe("Der Morgen kam");
  });

  it("puts a report made by a chapter that goes away into that chapter", async () => {
    const view = render(<Harness />);
    const text = await textView();
    act(() => {
      append(text, " kam");
      view.rerender(<Harness chapter="c2" />);
    });
    expect(chapter("c1")?.body).toBe("Der Morgen kam");
    expect(chapter("c2")?.body).toBe("Hallo Welt");
  });

  it("leaves the other chapters alone when the reporting one is gone", async () => {
    render(<Harness />);
    const text = await textView();
    act(() => {
      history.update((latest) => ({
        ...latest,
        chapters: latest.chapters.filter((item) => item.id !== "c1"),
      }));
      append(text, " kam");
    });
    expect(history.value?.chapters).toEqual([start.chapters[1]]);
    // Nothing was written at all, not even a structure.
    expect(history.value?.structure).toBeUndefined();
  });

  it("takes the text typed in the same moment along into the trash", async () => {
    render(<Harness />);
    const text = await textView();
    fireEvent.click(screen.getByRole("button", { name: "Kapitel löschen" }));
    const confirm = within(await screen.findByRole("alertdialog")).getByRole("button", {
      name: "Kapitel löschen",
    });
    act(() => {
      append(text, " kam");
      fireEvent.click(confirm);
    });
    expect(history.value?.trash?.[0].chapter.body).toBe("Der Morgen kam");
  });

  it("voids the last report of an editor whose world was loaded anew", async () => {
    const view = render(<Harness />);
    const text = await textView();
    const other: Manuscript = {
      chapters: [
        { id: "c1", title: "Andere Welt", body: "Anderer Text", note: "" },
        { id: "c2", title: "Zweites", body: "Noch einer", note: "" },
      ],
    };
    act(() => {
      append(text, " kam");
      history.load(other);
      view.rerender(<Harness chapter="c2" />);
    });
    expect(chapter("c1")?.body).toBe("Anderer Text");
    expect(chapter("c2")?.body).toBe("Noch einer");
  });

  it("shows what undo brings back even before the undone text was rendered", async () => {
    render(<Harness />);
    const text = await textView();
    act(() => {
      append(text, " kam");
      history.undo();
    });
    expect(history.value?.chapters[0].body).toBe("Der Morgen");
    expect(text.state.doc.toString()).toBe("Der Morgen");
    act(() => history.redo());
    expect(text.state.doc.toString()).toBe("Der Morgen kam");
  });

  it("shows a replaced text that equals one still on its way", async () => {
    render(<Harness />);
    const text = await textView();
    act(() => {
      append(text, "!");
      append(text, "?");
      history.update(
        (latest) => ({
          ...latest,
          chapters: latest.chapters.map((item) =>
            item.id === "c1" ? { ...item, body: "Der Morgen!" } : item,
          ),
        }),
        { replacesText: true },
      );
    });
    expect(text.state.doc.toString()).toBe("Der Morgen!");
  });

  it("opens no history step for a report that had arrived", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      render(<Harness />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      const text = viewOf(document.querySelector(".prose-editor .cm-content"));
      // The whole pause passes before the owner renders.
      act(() => {
        append(text, " kam");
        vi.advanceTimersByTime(400);
        // A busy machine fires the timer late, past the window in which changes share a step.
        vi.setSystemTime(Date.now() + 2000);
        vi.advanceTimersByTime(300);
      });
      act(() => history.undo());
      expect(history.value?.chapters[0].body).toBe("Der Morgen");
    } finally {
      vi.useRealTimers();
    }
  });
});

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { Suspense, useEffect, useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import {
  loadTextWorkspace,
  type Manuscript,
  replaceEntityMentions,
} from "../../modules/manuscript";
import { createDefaultStoryboardState } from "../../modules/storyboard";
import { calendarDay } from "../../shared/calendarDay";
import { editorViewOf } from "../../test/editorViewOf";
import { useHistoryState } from "./useHistoryState";
import { WorkspaceSurface } from "./WorkspaceSurface";

// T-204-3: what counts as written today, on the real editor and the real history.

const actions = { change: vi.fn(), undo: vi.fn(), redo: vi.fn(), canUndo: false, canRedo: false };
const START = "Anna ging. Tor und Tor und Tor.";
const start: Manuscript = {
  chapters: [
    {
      id: "c1",
      title: "Prolog",
      body: START,
      note: "",
      mentions: [
        {
          id: "m",
          elementId: "anna",
          from: 0,
          to: 4,
          surface: "Anna",
          source: "helper",
          confidence: 1,
        },
      ],
    },
    { id: "c2", title: "Am Hafen", body: "Noch ein Tor", note: "" },
  ],
};

beforeAll(async () => {
  window.innerWidth = 1400;
  await loadTextWorkspace();
});
afterEach(cleanup);

let history: ReturnType<typeof useHistoryState<Manuscript>>;
const taken = vi.fn();
beforeEach(() => taken.mockReset());

function Harness({ request = 0 }: { request?: number }) {
  const manuscriptHistory = useHistoryState<Manuscript>();
  const [chapter, setChapter] = useState("c1");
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
          figures={{ nodes: [{ id: "anna", x: 0, y: 0, name: "Anna" }], edges: [] }}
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
          onCurrentChapterId={setChapter}
          replaceRequest={request}
          onReplaceRequestTaken={taken}
        />
      </Suspense>
    </I18nProvider>
  );
}

const textView = async () => editorViewOf(await screen.findByLabelText("Kapiteltext"));
const body = (id = "c1") => history.value?.chapters.find((item) => item.id === id)?.body;
// The testing library does not know the role of <search>.
const bar = () => document.querySelector<HTMLElement>("search[aria-label='Suchen und ersetzen']");
const field = (name: string) => screen.getByRole("textbox", { name });
const fill = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));

async function openBar() {
  const view = render(<Harness />);
  const text = await textView();
  view.rerender(<Harness request={1} />);
  expect(bar()).toBeVisible();
  return { view, text };
}

const type = (text: Awaited<ReturnType<typeof textView>>, insert: string, from?: number) =>
  text.dispatch({
    changes: { from: from ?? text.state.doc.length, insert },
    userEvent: "input.type",
  });

const today = calendarDay(new Date());
const days = () => history.value?.writingDays;
const paste = (text: Awaited<ReturnType<typeof textView>>, insert: string) =>
  text.dispatch({
    changes: { from: text.state.doc.length, insert },
    userEvent: "input.paste",
  });

describe("what counts as written today", () => {
  it("counts typing and pasted text, and takes off what is removed", async () => {
    render(<Harness />);
    const text = await textView();
    act(() => type(text, " Noch vier neue Wörter"));
    expect(days()).toEqual({ [today]: 4 });
    act(() => paste(text, " und drei mehr"));
    expect(days()).toEqual({ [today]: 7 });
    act(() =>
      text.dispatch({ changes: { from: 0, to: "Anna ging. ".length }, userEvent: "delete" }),
    );
    expect(days()).toEqual({ [today]: 5 });
  });

  it("takes the count back with the words, and brings both again", async () => {
    render(<Harness />);
    const text = await textView();
    act(() => type(text, " Neu"));
    act(() => history.undo());
    expect(days()).toBeUndefined();
    act(() => history.redo());
    expect(days()).toEqual({ [today]: 1 });
  });

  it("does not count a replacement", async () => {
    await openBar();
    fill("Suchen", "Tor");
    fill("Ersetzen durch", "ein großes Tor");
    press("Alle im Kapitel ersetzen (3)");
    expect(body()).toContain("ein großes Tor");
    expect(days()).toBeUndefined();
  });

  it("does not count a renamed element", async () => {
    render(<Harness />);
    await textView();
    act(() =>
      history.update((latest) => replaceEntityMentions(latest, "anna", "Anna von Tor"), {
        replacesText: true,
        separateHistoryStep: true,
      }),
    );
    expect((await textView()).state.doc.toString()).toMatch(/^Anna von Tor ging/);
    expect(days()).toBeUndefined();
  });

  it("does not count a chapter that goes to the trash and comes back", async () => {
    render(<Harness />);
    await textView();
    press("Kapitel löschen");
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Kapitel löschen",
      }),
    );
    expect(history.value?.trash).toHaveLength(1);
    expect(days()).toBeUndefined();
    press("Rückgängig");
    expect(body()).toBe(START);
    expect(days()).toBeUndefined();
  });

  it("does not count in a chapter that is set aside, nor setting it aside", async () => {
    render(<Harness />);
    const text = await textView();
    const inBook = (value: boolean) =>
      act(() =>
        history.update((latest) => ({
          ...latest,
          chapters: latest.chapters.map((item) =>
            item.id === "c1" ? { ...item, inBook: value } : item,
          ),
        })),
      );
    inBook(false);
    act(() => type(text, " Notiz am Rande"));
    expect(body()).toContain("Notiz am Rande");
    expect(days()).toBeUndefined();
    inBook(true);
    expect(days()).toBeUndefined();
  });
});

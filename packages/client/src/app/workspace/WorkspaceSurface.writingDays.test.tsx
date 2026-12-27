import { act, cleanup, configure, fireEvent, render, screen, within } from "@testing-library/react";
import { Suspense, useEffect, useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import {
  bookWordCount,
  duePlan,
  loadTextWorkspace,
  type Manuscript,
  replaceEntityMentions,
} from "../../modules/manuscript";
import { createDefaultStoryboardState } from "../../modules/storyboard";
import { useToday } from "../../shared/hooks/useToday";
import { editorViewOf } from "../../test/editorViewOf";
import { useHistoryState } from "./useHistoryState";
import { WorkspaceSurface } from "./WorkspaceSurface";

// The whole workspace is drawn for each test: seconds on a busy machine, and nothing measures them.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 30_000 });
configure({ asyncUtilTimeout: 10_000 });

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
// 00:30 in Berlin, where it is Sunday already; in UTC it is still Saturday.
const today = "2026-03-29";
const zone = process.env.TZ;
beforeEach(() => {
  process.env.TZ = "Europe/Berlin";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime("2026-03-28T23:30:00Z");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

let history: ReturnType<typeof useHistoryState<Manuscript>>;
const taken = vi.fn();
beforeEach(() => taken.mockReset());

function Harness({ request = 0, book = start }: { request?: number; book?: Manuscript }) {
  const shownDay = useToday();
  const manuscriptHistory = useHistoryState<Manuscript>();
  const [chapter, setChapter] = useState("c1");
  const { load } = manuscriptHistory;
  useEffect(() => load(book), [load, book]);
  useEffect(() => {
    history = manuscriptHistory;
  });
  if (!manuscriptHistory.value) return null;
  return (
    <I18nProvider>
      <output aria-label="Tag">{shownDay}</output>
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

  it("shows the day it counts into, also when the computer slept over midnight", async () => {
    render(<Harness />);
    const text = await textView();
    act(() => type(text, " Neu"));
    vi.setSystemTime("2026-03-30T06:00:00Z");
    expect(screen.getByLabelText("Tag")).toHaveTextContent(today);
    act(() => type(text, " und mehr"));
    expect(days()).toEqual({ [today]: 1, "2026-03-30": 2 });
    expect(screen.getByLabelText("Tag")).toHaveTextContent("2026-03-30");
  });

  // Budget B1: a book of 500,000 words must not be counted again with every letter.
  it("reads the text of one chapter for one key press", async () => {
    const read = new Set<string>();
    const book: Manuscript = {
      chapters: Array.from({ length: 5 }, (_, at) => ({
        id: `c${at + 1}`,
        title: `Kapitel ${at + 1}`,
        get body() {
          read.add(this.id);
          return "Anna ging.";
        },
        note: "",
      })),
      writingGoal: { wordTarget: 1000, dueDate: "2026-04-30" },
    };
    // What the status line shows with every change.
    const count = () => {
      const latest = history.value as Manuscript;
      return [bookWordCount(latest), duePlan(latest, today)?.state];
    };
    render(<Harness book={book} />);
    const text = await textView();
    expect(count()).toEqual([10, "open"]);
    expect([...read].sort()).toEqual(["c1", "c2", "c3", "c4", "c5"]);
    read.clear();
    act(() => type(text, " Neu"));
    expect(count()).toEqual([11, "open"]);
    expect([...read]).toEqual(["c1"]);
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

  it("keeps a day the garden has grown on, until the words are undone (T-489)", async () => {
    render(<Harness />);
    const text = await textView();
    act(() => type(text, " wort".repeat(120)));
    act(() => paste(text, " ende"));
    expect(history.value?.writingGarden).toBeUndefined();
    act(() =>
      text.dispatch({
        changes: { from: START.length, to: text.state.doc.length },
        userEvent: "delete.selection",
      }),
    );
    expect(days()).toEqual({ [today]: 0 });
    expect(history.value?.writingGarden).toEqual({ keptDays: [today] });
    act(() => history.undo());
    // One step of the history: words, count and kept day go together.
    expect(body()).toBe(START);
    expect(days()).toBeUndefined();
    expect(history.value?.writingGarden).toBeUndefined();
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

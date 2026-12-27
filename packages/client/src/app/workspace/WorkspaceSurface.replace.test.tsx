import {
  act,
  cleanup,
  configure,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Suspense, useEffect, useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { loadTextWorkspace, type Manuscript } from "../../modules/manuscript";
import { createDefaultStoryboardState } from "../../modules/storyboard";
import { quiltorClient } from "../../platform";
import { editorViewOf } from "../../test/editorViewOf";
import { useHistoryState } from "./useHistoryState";
import { WorkspaceSurface } from "./WorkspaceSurface";

// T-204-5: the replace bar on the real editor and the real history.

const actions = { change: vi.fn(), undo: vi.fn(), redo: vi.fn(), canUndo: false, canRedo: false };
const NO_CHAPTER: Manuscript = { chapters: [] };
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

// The whole workspace is drawn for each test: seconds on a busy machine, and nothing measures them.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 30_000 });
configure({ asyncUtilTimeout: 10_000 });

beforeAll(async () => {
  window.innerWidth = 1400;
  await loadTextWorkspace();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

let history: ReturnType<typeof useHistoryState<Manuscript>>;
const taken = vi.fn();
beforeEach(() => taken.mockReset());

function Harness({
  request = 0,
  text = start,
  target = null,
}: {
  request?: number;
  text?: Manuscript;
  target?: Parameters<typeof WorkspaceSurface>[0]["target"];
}) {
  const manuscriptHistory = useHistoryState<Manuscript>();
  const [chapter, setChapter] = useState("c1");
  const { load } = manuscriptHistory;
  useEffect(() => load(text), [load, text]);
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
          target={target}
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
const undoButton = () => screen.queryByRole("button", { name: "Ersetzen rückgängig machen" });
const field = (name: string) => screen.getByRole("textbox", { name });
const fill = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const undoKey = (name: string, shiftKey = false) =>
  fireEvent.keyDown(field(name), { key: "z", ctrlKey: true, shiftKey });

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

describe("the replace bar", () => {
  it("opens empty with the focus in the search, and gives the request back", async () => {
    await openBar();
    expect(field("Suchen")).toHaveValue("");
    expect(field("Suchen")).toHaveFocus();
    expect(taken).toHaveBeenCalledOnce();
  });

  it("opens with the words selected at that moment", async () => {
    const view = render(<Harness />);
    const text = await textView();
    const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    act(() => text.dispatch({ selection: { anchor: 11, head: 14 } }));
    view.rerender(<Harness request={1} />);
    expect(field("Suchen")).toHaveValue("Tor");
    fill("Suchen", "");
    await act(frame);
    act(() => text.dispatch({ selection: { anchor: 0 } }));
    view.rerender(<Harness request={2} />);
    expect(field("Suchen")).toHaveValue("");
  });

  it("follows the height a keyboard leaves it", async () => {
    const viewport = Object.assign(new EventTarget(), { height: 800, offsetTop: 0 });
    vi.stubGlobal("visualViewport", viewport);
    await openBar();
    const height = () => bar()?.style.getPropertyValue("--visible-height");
    expect(height()).toBe("800px");
    viewport.height = 300;
    act(() => void viewport.dispatchEvent(new Event("resize")));
    expect(height()).toBe("300px");
  });

  it("goes to a hit first, replaces it, and goes on to the next one", async () => {
    await openBar();
    fill("Suchen", "Tor");
    fill("Ersetzen durch", "Pforte");
    press("Ersetzen");
    expect(body()).toBe(START);
    expect(screen.getByText("1 von 4")).toBeInTheDocument();
    press("Ersetzen");
    expect(body()).toBe("Anna ging. Pforte und Tor und Tor.");
    expect(screen.getByText("1 von 3")).toBeInTheDocument();
    press("Ersetzen");
    expect(body()).toBe("Anna ging. Pforte und Pforte und Tor.");
    // The editor shows it, and the link before it is still there.
    expect((await textView()).state.doc.toString()).toBe(body());
    expect(history.value?.chapters[0].mentions).toHaveLength(1);
  });

  it("does not search in its own replacement", async () => {
    await openBar();
    fill("Suchen", "Tor");
    fill("Ersetzen durch", "Tor Tor");
    press("Ersetzen");
    press("Ersetzen");
    press("Ersetzen");
    expect(body()).toBe("Anna ging. Tor Tor und Tor Tor und Tor.");
  });

  it("keeps the focus in the bar when it shows a hit", async () => {
    await openBar();
    fill("Suchen", "Tor");
    fireEvent.keyDown(field("Suchen"), { key: "Enter" });
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect((await textView()).state.selection.main.head).toBe(11);
    expect(field("Suchen")).toHaveFocus();
  });

  it("replaces all hits of the chapter and leaves the other chapters", async () => {
    await openBar();
    fill("Suchen", "Tor");
    fill("Ersetzen durch", "Tür");
    press("Alle im Kapitel ersetzen (3)");
    expect(body()).toBe("Anna ging. Tür und Tür und Tür.");
    expect(body("c2")).toBe("Noch ein Tor");
    expect(screen.getByText("3 ersetzt.")).toBeInTheDocument();
  });

  it("leaves linked places out until they are asked for", async () => {
    await openBar();
    fill("Suchen", "Anna");
    expect(screen.getByRole("button", { name: "Alle im Kapitel ersetzen (0)" })).toBeDisabled();
    const linked = screen.getByRole("checkbox", { name: /Auch verknüpfte Stellen ersetzen \(1\)/ });
    fireEvent.click(linked);
    fill("Ersetzen durch", "Berta");
    press("Alle im Kapitel ersetzen (1)");
    expect(body()).toBe("Berta ging. Tor und Tor und Tor.");
    expect(history.value?.chapters[0].mentions).toEqual([]);
  });

  it("says before a linked hit is replaced that its link goes", async () => {
    await openBar();
    fill("Suchen", "Anna");
    expect(screen.queryByText(/geht die Verknüpfung verloren/)).toBeNull();
    fireEvent.keyDown(field("Suchen"), { key: "Enter" });
    expect(screen.getByText(/geht die Verknüpfung verloren/)).toBeInTheDocument();
  });

  it("switches whole words off for a text with a blank at its end", async () => {
    await openBar();
    fill("Suchen", "Tor");
    const whole = () => screen.getByRole("checkbox", { name: "Nur ganze Wörter" });
    fireEvent.click(whole());
    expect(whole()).toBeChecked();
    fill("Suchen", "Tor ");
    expect(whole()).toBeDisabled();
    expect(whole()).not.toBeChecked();
    expect(whole()).toHaveAccessibleDescription(/Leerzeichen/);
    fill("Ersetzen durch", "");
    press("Alle im Kapitel ersetzen (2)");
    expect(body()).toBe("Anna ging. und und Tor.");
  });

  it("skips and counts what changed in the same moment", async () => {
    const { text } = await openBar();
    fill("Suchen", "Tor");
    fill("Ersetzen durch", "Tür");
    act(() => {
      type(text, "Oh, ", 0);
      press("Alle im Kapitel ersetzen (3)");
    });
    expect(body()).toBe(`Oh, ${START}`);
    expect(screen.getByText(/^0 ersetzt\. 3 ausgelassen/)).toBeInTheDocument();
    expect(undoButton()).toBeNull();
  });
});

describe("the words the author was at", () => {
  /** What Escape and the next key press do to the text. */
  const writeOn = async (text: Awaited<ReturnType<typeof textView>>) => {
    fireEvent.keyDown(field("Suchen"), { key: "Escape" });
    act(() => text.dispatch(text.state.replaceSelection("|")));
  };

  it.each([
    [START.length, "Anna ging. Pforte und Pforte und Pforte.|"],
    [START.indexOf(" und Tor."), "Anna ging. Pforte und Pforte| und Pforte."],
  ])("are where the caret stands after replacing all: %i", async (at, expected) => {
    const { text } = await openBar();
    act(() => text.dispatch({ selection: { anchor: at } }));
    fill("Suchen", "Tor");
    fill("Ersetzen durch", "Pforte");
    press("Alle im Kapitel ersetzen (3)");
    await writeOn(text);
    expect(body()).toBe(expected);
  });

  it("are not deleted by the next key press where a hit was selected", async () => {
    const { text } = await openBar();
    act(() => text.dispatch({ selection: { anchor: 27, head: 30 } }));
    fill("Suchen", "Tor");
    fill("Ersetzen durch", "Pforte");
    press("Alle im Kapitel ersetzen (3)");
    await writeOn(text);
    expect(body()).toBe("Anna ging. Pforte und Pforte und Pforte|.");
  });

  it("are the same again after the undo", async () => {
    const { text } = await openBar();
    act(() => text.dispatch({ selection: { anchor: 18 } }));
    fill("Suchen", "Tor");
    fill("Ersetzen durch", "Pforte");
    press("Alle im Kapitel ersetzen (3)");
    press("Ersetzen rückgängig machen");
    await writeOn(text);
    expect(body()).toBe("Anna ging. Tor und| Tor und Tor.");
  });

  it("are behind the last replaced hit that can be seen", async () => {
    const { text } = await openBar();
    vi.spyOn(text, "coordsAtPos").mockImplementation((at) =>
      at < 25
        ? { left: 0, right: 0, top: 10, bottom: 20 }
        : { left: 0, right: 0, top: 9000, bottom: 9010 },
    );
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 500, 500),
    );
    fill("Suchen", "Tor");
    fill("Ersetzen durch", "Pforte");
    press("Alle im Kapitel ersetzen (3)");
    vi.restoreAllMocks();
    await writeOn(text);
    expect(body()).toBe("Anna ging. Pforte und Pforte| und Pforte.");
  });
});

describe("where replacing goes on", () => {
  const enter = () => fireEvent.keyDown(field("Ersetzen durch"), { key: "Enter" });

  it("is the hit an undo brings back, one step after the other", async () => {
    await openBar();
    fill("Suchen", "Tor");
    fill("Ersetzen durch", "Pforte");
    enter();
    enter();
    expect(screen.getByText("1 von 3")).toBeInTheDocument();
    undoKey("Ersetzen durch");
    expect(body()).toBe(START);
    expect(screen.getByText("1 von 4")).toBeInTheDocument();
    enter();
    enter();
    expect(body()).toBe("Anna ging. Pforte und Pforte und Tor.");
    act(() => history.undo());
    act(() => history.undo());
    expect(screen.getByText("1 von 4")).toBeInTheDocument();
    enter();
    expect(body()).toBe("Anna ging. Pforte und Tor und Tor.");
  });

  it("is not the old word typed again", async () => {
    const { text } = await openBar();
    fill("Suchen", "Tor");
    fill("Ersetzen durch", "Tür");
    enter();
    enter();
    act(() =>
      text.dispatch({ changes: { from: 12, to: 14, insert: "or" }, userEvent: "input.type" }),
    );
    expect(body()).toBe(START);
    expect(screen.queryByText("1 von 4")).toBeNull();
  });

  it("is the chapter that was chosen meanwhile", async () => {
    await openBar();
    fill("Suchen", "Tor");
    fill("Ersetzen durch", "Tür");
    enter();
    fireEvent.click(screen.getByRole("button", { name: /Am Hafen \d+ Wörter/ }));
    await waitFor(async () => expect((await textView()).state.doc.toString()).toBe("Noch ein Tor"));
    enter();
    expect(screen.getByText("4 von 4")).toBeInTheDocument();
    enter();
    expect(body("c2")).toBe("Noch ein Tür");
    expect(body()).toBe(START);
  });
});

it("asks for the linked places anew with every search and in every chapter", async () => {
  await openBar();
  act(() =>
    history.update((latest) => ({
      ...latest,
      chapters: latest.chapters.map((chapter) =>
        chapter.id === "c2"
          ? { ...chapter, body: START, mentions: start.chapters[0].mentions }
          : chapter,
      ),
    })),
  );
  const linked = () => screen.getByRole("checkbox", { name: /Auch verknüpfte Stellen/ });
  fill("Suchen", "Anna");
  fireEvent.click(linked());
  expect(linked()).toBeChecked();
  fill("Suchen", "Ann");
  fill("Suchen", "Anna");
  expect(linked()).not.toBeChecked();
  fireEvent.click(linked());
  fireEvent.click(screen.getByRole("button", { name: /Am Hafen \d+ Wörter/ }));
  await waitFor(() => expect(linked()).not.toBeChecked());
  fireEvent.click(screen.getByRole("button", { name: /Prolog \d+ Wörter/ }));
  await waitFor(() => expect(screen.getByLabelText("Kapiteltext")).toBeVisible());
  expect(linked()).not.toBeChecked();
});

it("leaves no grammar suggestion at a place of the old text", async () => {
  const { writingAssistance } = quiltorClient.application;
  vi.spyOn(writingAssistance, "status").mockResolvedValue({
    ok: true,
    installed: true,
    stale: false,
    version: "test",
    grammar: {
      supported: true,
      unsupportedReason: "",
      available: true,
      installed: true,
      running: false,
      version: "6.6",
      javaVersion: 17,
      javaRequired: 17,
      externalConfigured: false,
      externalEnabled: false,
      download: { url: "", checksum: "", license: "LGPL" },
    },
  });
  vi.spyOn(writingAssistance, "checkGrammar").mockResolvedValue({
    ok: true,
    locale: "de-DE",
    issues: [
      {
        id: "i1",
        from: 27,
        to: 30,
        ruleId: "SPELL",
        category: "Rechtschreibung",
        message: "Möglicher Fehler",
        replacements: ["Turm"],
      },
    ],
  });
  await openBar();
  fireEvent.click(screen.getByRole("radio", { name: "Schreibhilfe" }));
  fireEvent.click(await screen.findByRole("tab", { name: "Grammatik" }));
  await screen.findByText(/LanguageTool 6\.6/);
  press("Text prüfen");
  const finding = () => document.querySelector(".grammar-issue-row");
  await waitFor(() => expect(finding()).toHaveTextContent(/Tor.*Rechtschreibung/));
  fill("Suchen", "Tor");
  fill("Ersetzen durch", "Pforte");
  press("Alle im Kapitel ersetzen (3)");
  expect(finding()).toBeNull();
});

describe("undo with the focus in the bar", () => {
  it("takes back exactly the replacement, not what was typed just before", async () => {
    const { text } = await openBar();
    fill("Suchen", "Tor");
    fill("Ersetzen durch", "Tür");
    act(() => type(text, " Ende"));
    press("Alle im Kapitel ersetzen (3)");
    undoKey("Ersetzen durch");
    expect(body()).toBe(`${START} Ende`);
    undoKey("Ersetzen durch", true);
    expect(body()).toBe("Anna ging. Tür und Tür und Tür. Ende");
  });

  it("gives two quick replacements a step each", async () => {
    await openBar();
    fill("Suchen", "Tor");
    fill("Ersetzen durch", "Tür");
    press("Ersetzen");
    press("Ersetzen");
    press("Ersetzen");
    act(() => history.undo());
    expect(body()).toBe("Anna ging. Tür und Tor und Tor.");
    act(() => history.undo());
    expect(body()).toBe(START);
  });

  it("leaves the typing in a field to the field", async () => {
    await openBar();
    fill("Suchen", "Tor");
    fill("Ersetzen durch", "Tür");
    press("Alle im Kapitel ersetzen (3)");
    const after = body();
    fill("Suchen", "Tür");
    // Not prevented: the browser undoes the typing.
    expect(undoKey("Suchen")).toBe(true);
    expect(body()).toBe(after);
    fill("Suchen", "Tor");
    expect(undoKey("Suchen")).toBe(false);
    expect(body()).toBe(START);
  });

  it("does nothing to what was written before the bar was opened", async () => {
    const view = render(<Harness />);
    const text = await textView();
    act(() => type(text, " Ein Absatz."));
    view.rerender(<Harness request={1} />);
    expect(undoKey("Suchen")).toBe(false);
    expect(body()).toBe(`${START} Ein Absatz.`);
  });

  it("offers the undo only while the replacement is the newest step", async () => {
    const { text } = await openBar();
    fill("Suchen", "Tor");
    fill("Ersetzen durch", "Tür");
    press("Alle im Kapitel ersetzen (3)");
    expect(undoButton()).toBeVisible();
    act(() => type(text, " Mehr."));
    expect(undoButton()).toBeNull();
    undoKey("Ersetzen durch");
    expect(body()).toBe("Anna ging. Tür und Tür und Tür. Mehr.");
  });

  it("undoes with its button and keeps the focus in the bar", async () => {
    await openBar();
    fill("Suchen", "Tor");
    fill("Ersetzen durch", "Tür");
    press("Alle im Kapitel ersetzen (3)");
    undoButton()?.focus();
    expect(undoButton()).toHaveFocus();
    press("Ersetzen rückgängig machen");
    expect(body()).toBe(START);
    expect(field("Suchen")).toHaveFocus();
  });

  it.each([
    ["Alle im Kapitel ersetzen (1)", 1],
    ["Ersetzen", 2],
  ])("keeps the focus when %s has nothing left to replace", async (name, presses) => {
    const { text } = await openBar();
    act(() => type(text, " Ein Fest."));
    fill("Suchen", "Fest");
    fill("Ersetzen durch", "Ball");
    screen.getByRole("button", { name }).focus();
    for (let count = 0; count < presses; count += 1) press(name);
    expect(body()).toBe(`${START} Ein Ball.`);
    expect(field("Suchen")).toHaveFocus();
    // The first undo is that of the replacement, a second one does nothing.
    expect(undoKey("Suchen")).toBe(false);
    expect(undoKey("Suchen")).toBe(false);
    expect(body()).toBe(`${START} Ein Fest.`);
    fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
    expect(bar()).toBeNull();
  });

  it("leaves the focus alone after a touch", async () => {
    await openBar();
    fill("Suchen", "Tor");
    const button = screen.getByRole("button", { name: "Alle im Kapitel ersetzen (3)" });
    button.focus();
    const touch = createEvent.click(button);
    Object.defineProperty(touch, "pointerType", { value: "touch" });
    fireEvent(button, touch);
    expect(body()).toBe("Anna ging.  und  und .");
    expect(button).toBeDisabled();
    expect(field("Suchen")).not.toHaveFocus();
  });

  it("leaves the focus in the text the author went on writing", async () => {
    const book = {
      chapters: [
        { ...start.chapters[1], id: "c1", title: "Prolog", body: "Ein Tor" },
        start.chapters[1],
      ],
    };
    const view = render(<Harness text={book} />);
    await textView();
    view.rerender(<Harness text={book} request={1} />);
    fill("Suchen", "Tor");
    fill("Ersetzen durch", "Tür");
    // To the hit, the replacement, and to the hit of the next chapter.
    for (let count = 0; count < 3; count += 1) press("Ersetzen");
    expect(body()).toBe("Ein Tür");
    await waitFor(async () => expect((await textView()).state.doc.toString()).toBe("Noch ein Tor"));
    const text = await textView();
    act(() => {
      text.focus();
      type(text, "o", 10);
    });
    expect(body("c2")).toBe("Noch ein Toor");
    expect(screen.getByRole("button", { name: "Ersetzen" })).toBeDisabled();
    expect(text.hasFocus).toBe(true);
  });

  it("does not bring back something else than the replacement", async () => {
    const { text } = await openBar();
    fill("Suchen", "Tor");
    fill("Ersetzen durch", "Tür");
    press("Alle im Kapitel ersetzen (3)");
    undoKey("Ersetzen durch");
    act(() => type(text, " Neu."));
    act(() => history.undo());
    expect(body()).toBe(START);
    undoKey("Ersetzen durch", true);
    expect(body()).toBe(START);
  });
});

describe("where the bar cannot be seen", () => {
  it("does not open in the print preview, and the menu entry is off", async () => {
    const view = render(<Harness />);
    await textView();
    press("Weitere Aktionen");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Druckansicht" }));
    press("Weitere Aktionen");
    expect(await screen.findByRole("menuitem", { name: /Suchen und ersetzen/ })).toBeDisabled();
    view.rerender(<Harness request={1} />);
    expect(bar()).toBeNull();
    expect(taken).toHaveBeenCalledOnce();
  });

  it("closes with the versions panel, which holds the text still", async () => {
    vi.spyOn(quiltorClient.application.history, "log").mockResolvedValue({ ok: true, commits: [] });
    await openBar();
    fill("Suchen", "Tor");
    press("Weitere Aktionen");
    fireEvent.click(await screen.findByRole("menuitem", { name: "Versionen" }));
    await waitFor(() => expect(bar()).toBeNull());
    press("Weitere Aktionen");
    expect(await screen.findByRole("menuitem", { name: /Suchen und ersetzen/ })).toBeDisabled();
    fireEvent.click(screen.getByRole("menuitem", { name: "Versionen" }));
    const entry = async () => {
      if (!screen.queryByRole("menuitem", { name: /Suchen und ersetzen/ }))
        press("Weitere Aktionen");
      return screen.findByRole("menuitem", { name: /Suchen und ersetzen/ });
    };
    expect(await entry()).toBeEnabled();
    expect(bar()).toBeNull();
  });

  it("does not open without a chapter, nor later when there is one", async () => {
    const view = render(<Harness text={NO_CHAPTER} />);
    fireEvent.click(await screen.findByRole("button", { name: "Weitere Aktionen" }));
    expect(await screen.findByRole("menuitem", { name: /Suchen und ersetzen/ })).toBeDisabled();
    view.rerender(<Harness text={NO_CHAPTER} request={1} />);
    expect(taken).toHaveBeenCalledOnce();
    act(() => history.update(() => start));
    await textView();
    expect(bar()).toBeNull();
  });

  it("gives its place to a search from the whole world", async () => {
    const { view } = await openBar();
    fill("Suchen", "Kern");
    fireEvent.click(screen.getByRole("checkbox", { name: /Groß/ }));
    view.rerender(
      <Harness
        request={1}
        target={{
          workspace: "text",
          id: "c1",
          requestId: 1,
          textSearch: { query: "tor ", from: 11, to: 14 },
        }}
      />,
    );
    await waitFor(() => expect(bar()).toBeNull());
    // As without the bar: blanks cut off, capitals as they come.
    expect(screen.getByText("1 von 4")).toBeInTheDocument();
  });

  it("closes with Escape and leaves the text the focus", async () => {
    await openBar();
    fireEvent.keyDown(field("Suchen"), { key: "Escape" });
    expect(bar()).toBeNull();
    expect((await textView()).hasFocus).toBe(true);
  });
});

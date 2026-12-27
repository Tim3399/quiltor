import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
    press("Ersetzen rückgängig machen");
    expect(body()).toBe(START);
    expect(field("Suchen")).toHaveFocus();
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
  });

  it("closes with Escape and leaves the text the focus", async () => {
    await openBar();
    fireEvent.keyDown(field("Suchen"), { key: "Escape" });
    expect(bar()).toBeNull();
    expect((await textView()).hasFocus).toBe(true);
  });
});

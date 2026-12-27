import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Suspense, useEffect, useLayoutEffect, useState } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { loadTextWorkspace, type Manuscript } from "../../modules/manuscript";
import { createDefaultStoryboardState } from "../../modules/storyboard";
import { quiltorClient } from "../../platform";
import { editorViewOf } from "../../test/editorViewOf";
import { useHistoryState } from "./useHistoryState";
import { WorkspaceSurface } from "./WorkspaceSurface";

// T-204-6: the replace in the whole book on the real editor and the real history.

const actions = { change: vi.fn(), undo: vi.fn(), redo: vi.fn(), canUndo: false, canRedo: false };
const mention = (from: number) => ({
  id: `m${from}`,
  elementId: "anna",
  from,
  to: from + 4,
  surface: "Anna",
  source: "helper" as const,
  confidence: 1,
});
const start: Manuscript = {
  chapters: [
    { id: "c1", title: "Prolog", body: "Tor und Tor.", note: "" },
    { id: "c2", title: "Am Hafen", body: "Anna am Tor.", note: "", mentions: [mention(0)] },
    { id: "c3", title: "Skizze", body: "Noch ein Tor.", note: "", inBook: false },
  ],
};

beforeAll(async () => {
  window.innerWidth = 1400;
  await loadTextWorkspace();
});
afterEach(cleanup);

type Saved = Awaited<ReturnType<typeof quiltorClient.application.backup.saveSnapshot>>;
const snapshot = vi.spyOn(quiltorClient.application.backup, "saveSnapshot");
const save = vi.fn<() => Promise<void>>();
let history: ReturnType<typeof useHistoryState<Manuscript>>;
beforeEach(() => {
  save.mockReset().mockResolvedValue();
  snapshot.mockReset().mockResolvedValue({ ok: true, created: true, log: [] } as unknown as Saved);
});

function Harness({ request = 0, versions = true }: { request?: number; versions?: boolean }) {
  const manuscriptHistory = useHistoryState<Manuscript>();
  const [chapter, setChapter] = useState("c1");
  const { load } = manuscriptHistory;
  useEffect(() => load(start), [load]);
  // In the same commit that takes the dialog away: a test may look right after that.
  useLayoutEffect(() => {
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
          onSave={save}
          currentChapterId={chapter}
          onCurrentChapterId={setChapter}
          replaceRequest={request}
          versionsAvailable={versions}
        />
      </Suspense>
    </I18nProvider>
  );
}

const bodies = () => history.value?.chapters.map(({ body }) => body);
const START = start.chapters.map(({ body }) => body);
const DONE = ["Tür und Tür.", "Anna am Tür.", "Noch ein Tür."];
const fill = (name: string, value: string) =>
  fireEvent.change(screen.getByRole("textbox", { name }), { target: { value } });
const dialog = () => within(screen.getByRole("dialog", { name: "Im ganzen Buch ersetzen" }));
const confirm = () => dialog().getByRole("button", { name: /^Ausgewählte ersetzen/ });
const closed = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

async function openDialog(query: string, replacement: string, versions = true) {
  const view = render(<Harness versions={versions} />);
  await screen.findByLabelText("Kapiteltext");
  view.rerender(<Harness request={1} versions={versions} />);
  fill("Suchen", query);
  fill("Ersetzen durch", replacement);
  openAgain();
}
const openAgain = () => fireEvent.click(screen.getByRole("button", { name: "Im ganzen Buch …" }));

describe("the replace in the whole book", () => {
  it("shows every hit by chapter and says what is not searched", async () => {
    await openDialog("Tor", "Tür");
    const names = dialog()
      .getAllByRole("checkbox")
      .map((box) => box.closest("label")?.textContent);
    expect(names).toEqual([
      "Tor → Tür und Tor.",
      "Tor und Tor → Tür.",
      "Anna am Tor → Tür.",
      "Noch ein Tor → Tür.",
    ]);
    expect(dialog().getByRole("heading", { name: /^Skizze/ })).toHaveTextContent(
      "Skizze · Zurückgestellt",
    );
    expect(dialog().getByRole("heading", { name: "Prolog" })).toBeVisible();
    expect(dialog().getByText(/Kapiteltitel, Notizen und der Papierkorb/)).toBeVisible();
    expect(dialog().getByText("Treffer: 4 · Kapitel: 3 · ausgewählt: 4")).toBeVisible();
  });

  it("saves, keeps a version, replaces, and one undo takes everything back", async () => {
    const order: string[] = [];
    save.mockImplementation(async () => void order.push("save"));
    snapshot.mockImplementation(async (name, upload) => {
      order.push("keep");
      expect(bodies()).toEqual(START);
      expect([name, upload]).toEqual(["Vor dem Ersetzen: „Tor“ → „Tür“", false]);
      return { ok: true, created: true, log: [] } as unknown as Saved;
    });
    await openDialog("Tor", "Tür");
    fireEvent.click(confirm());
    await closed();
    expect(order).toEqual(["save", "keep"]);
    expect(bodies()).toEqual(DONE);
    const text = editorViewOf(await screen.findByLabelText("Kapiteltext"));
    expect(text.state.doc.toString()).toBe(DONE[0]);
    expect(text.hasFocus).toBe(true);
    expect(screen.getByText("4 ersetzt.")).toBeInTheDocument();
    act(() => history.undo());
    expect(bodies()).toEqual(START);
  });

  it("leaves the caret at its words, and brings it back to them", async () => {
    await openDialog("Tor", "Pforte");
    const text = editorViewOf(await screen.findByLabelText("Kapiteltext"));
    const at = () => text.state.doc.sliceString(text.state.selection.main.head);
    act(() => text.dispatch({ selection: { anchor: START[0].indexOf("nd ") } }));
    const words = at().slice(0, 3);
    fireEvent.click(confirm());
    await closed();
    act(() => text.dispatch({ selection: { anchor: "Pforte u".length } }));
    act(() => history.undo());
    expect(text.state.doc.toString()).toBe(START[0]);
    expect(at().slice(0, 3)).toBe(words);
    act(() => history.redo());
    expect(at().slice(0, 3)).toBe(words);
  });

  it("deletes the words in all chapters, and one undo brings them back", async () => {
    await openDialog(" Tor", "");
    expect(dialog().getByText(/wird gelöscht\./)).toHaveTextContent("„ Tor“ wird gelöscht.");
    expect(document.querySelector("ins")).toBeNull();
    fireEvent.click(confirm());
    await closed();
    expect(bodies()).toEqual(["Tor und.", "Anna am.", "Noch ein."]);
    act(() => history.undo());
    expect(bodies()).toEqual(START);
  });

  it("changes only what is ticked", async () => {
    await openDialog("Tor", "Tür");
    fireEvent.click(dialog().getByRole("checkbox", { name: /Tor und/ }));
    fireEvent.click(dialog().getByRole("checkbox", { name: /Noch ein/ }));
    expect(confirm()).toHaveTextContent("(2)");
    fireEvent.click(confirm());
    await closed();
    expect(bodies()).toEqual(["Tür und Tor.", "Anna am Tür.", "Noch ein Tor."]);
  });

  it("leaves linked places unticked until they are asked for, and points to renaming", async () => {
    await openDialog("Anna", "Berta");
    expect(dialog().getByText(/ist der Name eines Elements/)).toBeVisible();
    const hit = () => dialog().getByRole("checkbox", { name: /am Tor/ });
    expect(hit()).not.toBeChecked();
    expect(hit()).toHaveAccessibleDescription("Verknüpft");
    expect(confirm()).toBeDisabled();
    fireEvent.click(dialog().getByRole("checkbox", { name: /verknüpfte Stellen ersetzen \(1\)/ }));
    expect(hit()).toBeChecked();
    fireEvent.click(confirm());
    await closed();
    expect(bodies()?.[1]).toBe("Berta am Tor.");
  });

  it("replaces where the state was a version already, and says so", async () => {
    snapshot.mockResolvedValue({ ok: true, created: false, log: [] } as unknown as Saved);
    await openDialog("Tor", "Tür");
    expect(dialog().getByText(/Ist der jetzige Stand schon eine Version/)).toBeVisible();
    fireEvent.click(confirm());
    await closed();
    expect(bodies()).toEqual(DONE);
    expect(
      screen.getByText("4 ersetzt. Der Stand davor war schon als Version festgehalten."),
    ).toBeInTheDocument();
  });

  it.each([
    ["the text cannot be saved", () => save.mockRejectedValueOnce(new Error("offline"))],
    ["the version cannot be kept", () => snapshot.mockRejectedValueOnce(new Error("full"))],
  ])("replaces nothing when %s, and a second try does", async (_case, fail) => {
    fail();
    await openDialog("Tor", "Tür");
    fireEvent.click(confirm());
    expect(await dialog().findByText(/Es wurde nichts ersetzt/)).toBeVisible();
    expect(bodies()).toEqual(START);
    fireEvent.click(confirm());
    await closed();
    expect(bodies()).toEqual(DONE);
  });

  it("leaves out and names a chapter that changed since the list was made", async () => {
    await openDialog("Tor", "Tür");
    act(() =>
      history.update((latest) => ({
        ...latest,
        chapters: latest.chapters.map((chapter) =>
          chapter.id === "c2" ? { ...chapter, body: `${chapter.body} Abends.` } : chapter,
        ),
      })),
    );
    fireEvent.click(confirm());
    await closed();
    expect(bodies()).toEqual([DONE[0], "Anna am Tor. Abends.", DONE[2]]);
    expect(screen.getByText(/^3 ersetzt\. Nicht ersetzt, .*: Am Hafen\.$/)).toBeInTheDocument();
  });

  it("cannot be closed or pressed again while the version is being kept", async () => {
    let done = () => {};
    save.mockImplementation(() => new Promise((resolve) => (done = resolve)));
    await openDialog("Tor", "Tür");
    fireEvent.click(confirm());
    fireEvent.keyDown(document, { key: "Escape" });
    expect(dialog().getByRole("button", { name: "Abbrechen" })).toBeDisabled();
    fireEvent.click(confirm());
    await act(async () => done());
    await closed();
    expect(save).toHaveBeenCalledOnce();
    expect(bodies()).toEqual(DONE);
  });

  it("replaces without a version in the example world's preview, and says so", async () => {
    await openDialog("Tor", "Tür", false);
    expect(dialog().getByText(/Die Beispielwelt hält keine Versionen fest/)).toBeVisible();
    fireEvent.click(confirm());
    await closed();
    expect(snapshot).not.toHaveBeenCalled();
    expect(bodies()).toEqual(DONE);
  });
});

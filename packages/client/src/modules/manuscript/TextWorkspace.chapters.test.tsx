import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useLayoutEffect, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { uiLocaleStorageKey } from "../../i18n";
import { quiltorClient } from "../../platform";
import { editorViewOf } from "../../test/editorViewOf";
import type { Manuscript } from "./model";
import { TextWorkspace } from "./TextWorkspace";
import {
  figures,
  manuscript,
  renderWorkspace,
  requireValue,
  TestProviders,
} from "./TextWorkspace.testSupport";

describe("TextWorkspace chapter binder", () => {
  it("keeps a chapter chosen before the effects of the first picture ran (T-714)", () => {
    const first = requireValue(manuscript.chapters[0]);
    const two: Manuscript = {
      ...manuscript,
      chapters: [first, { ...first, id: "chosen", title: "Gewählt" }],
    };
    let open = "";
    function App() {
      const [chapterId, setChapterId] = useState(first.id);
      open = chapterId;
      // The choice comes right after the commit, as a click on a slow machine does.
      useLayoutEffect(() => setChapterId("chosen"), []);
      return (
        <TextWorkspace
          manuscript={two}
          figures={figures}
          onChange={vi.fn()}
          focus={false}
          onFocus={vi.fn()}
          currentChapterId={chapterId}
          onCurrentChapterId={setChapterId}
        />
      );
    }
    render(<App />, { wrapper: TestProviders });
    expect(open).toBe("chosen");
    expect(screen.getByLabelText("Kapiteltitel")).toHaveValue("Gewählt");
  });

  it("saves the chapter note from the right column", () => {
    const onChange = vi.fn();
    const view = renderWorkspace({
      manuscript,
      figures,
      onChange,
      focus: false,
      onFocus: vi.fn(),
      viewportMode: "wide",
      binderOpen: true,
      inspectorOpen: true,
    });
    const controls = within(within(view.container).getByRole("complementary", { name: "Details" }));
    const note = editorViewOf(controls.getByLabelText("Kapitelnotiz"));
    act(() =>
      note.dispatch({
        changes: { from: 0, to: note.state.doc.length, insert: "Die Unruhe nur andeuten." },
        userEvent: "input",
      }),
    );
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        chapters: [expect.objectContaining({ id: "c1", note: "Die Unruhe nur andeuten." })],
      }),
    );
  });

  it("sets the goal of the open chapter and leads to the goals of the book", async () => {
    const onChange = vi.fn();
    const onOpenWritingGoals = vi.fn();
    const view = renderWorkspace({
      manuscript,
      figures,
      onChange,
      onOpenWritingGoals,
      focus: false,
      onFocus: vi.fn(),
      viewportMode: "wide",
      binderOpen: true,
      inspectorOpen: true,
    });
    const details = within(within(view.container).getByRole("complementary", { name: "Details" }));
    const goal = details.getByRole("textbox", { name: "Wortziel des Kapitels" });
    fireEvent.change(goal, { target: { value: "2.000" } });
    fireEvent.blur(goal);
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        chapters: [expect.objectContaining({ id: "c1", wordTarget: 2000 })],
      }),
    );
    fireEvent.click(details.getByRole("button", { name: "Schreibziele für das Buch" }));
    expect(onOpenWritingGoals).toHaveBeenCalledTimes(1);
    fireEvent.click(within(view.container).getByRole("button", { name: "Weitere Aktionen" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Schreibziele" }));
    expect(onOpenWritingGoals).toHaveBeenCalledTimes(2);
  });

  it("has the garden between the chapters and the trash, and in the menu", async () => {
    const onOpenGarden = vi.fn();
    const view = renderWorkspace({
      manuscript,
      figures,
      onChange: vi.fn(),
      onOpenGarden,
      garden: <p>garden</p>,
      focus: false,
      onFocus: vi.fn(),
      viewportMode: "wide",
      binderOpen: true,
      inspectorOpen: false,
    });
    const garden = within(view.container).getByText("garden");
    const sideOf = (text: string) =>
      garden.compareDocumentPosition(within(view.container).getAllByText(text)[0]);
    expect(sideOf("Papierkorb")).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(sideOf("Prolog")).toBe(Node.DOCUMENT_POSITION_PRECEDING);
    fireEvent.click(within(view.container).getByRole("button", { name: "Weitere Aktionen" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Schreibgarten" }));
    expect(onOpenGarden).toHaveBeenCalledOnce();
  });

  it("writes the standard pages of a chapter with a decimal point in English", () => {
    localStorage.setItem(uiLocaleStorageKey, "en");
    try {
      const view = renderWorkspace({
        manuscript,
        figures,
        onChange: vi.fn(),
        focus: false,
        onFocus: vi.fn(),
        viewportMode: "wide",
        binderOpen: true,
        inspectorOpen: true,
      });
      const pages = within(view.container).getByText("Standard pages");
      expect(pages.nextSibling).toHaveTextContent("0.0");
    } finally {
      localStorage.removeItem(uiLocaleStorageKey);
    }
  });

  it("shows words, characters and standard pages in the chapter section", async () => {
    function Stateful() {
      const [value, setValue] = useState<Manuscript>(manuscript);
      return (
        <TextWorkspace
          manuscript={value}
          figures={figures}
          onChange={setValue}
          focus={false}
          onFocus={vi.fn()}
          viewportMode="wide"
          binderOpen
          inspectorOpen
        />
      );
    }
    const view = render(
      <TestProviders>
        <Stateful />
      </TestProviders>,
    );
    // The chapter's counts stand on the right, no longer duplicated in the context bar.
    const status = within(within(view.container).getByRole("complementary", { name: "Details" }));
    expect(status.getByText("Wörter").nextSibling).toHaveTextContent("2");
    expect(status.getByText("Zeichen").nextSibling).toHaveTextContent("10");
    expect(status.getByText("Normseiten").nextSibling).toHaveTextContent("0,0");
    const editor = editorViewOf(within(view.container).getByLabelText("Kapiteltext"));
    act(() =>
      editor.dispatch({
        changes: { from: 0, to: editor.state.doc.length, insert: "Ein Satz mehr im Kapitel" },
        userEvent: "input",
      }),
    );
    await waitFor(() => expect(status.getByText("Zeichen").nextSibling).toHaveTextContent("24"));
    expect(status.getByText("Wörter").nextSibling).toHaveTextContent("5");
  });

  it("offers chapter commands in the active chapter row's context menu", async () => {
    const twoChapters = {
      chapters: [
        ...manuscript.chapters,
        { id: "c2", title: "Aufbruch", body: "Der Weg beginnt.", note: "" },
      ],
    };
    const onChange = vi.fn();
    const view = renderWorkspace({
      manuscript: twoChapters,
      figures,
      onChange,
      focus: false,
      onFocus: vi.fn(),
      viewportMode: "wide",
      binderOpen: true,
      inspectorOpen: true,
    });
    const binder = within(within(view.container).getByRole("complementary", { name: "Kapitel" }));
    fireEvent.click(binder.getByRole("button", { name: "Kapitelaktionen: Prolog" }));
    const actions = within(await screen.findByRole("menu", { name: "Kapitelaktionen: Prolog" }));
    expect(actions.getByRole("menuitem", { name: "Nach oben" })).toBeDisabled();
    expect(actions.getByRole("menuitem", { name: "Kapitel als Markdown" })).toBeVisible();
    expect(actions.getByRole("menuitem", { name: "Kapitel löschen" })).toBeVisible();
    fireEvent.click(actions.getByRole("menuitem", { name: "Nach unten" }));
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        chapters: [expect.objectContaining({ id: "c2" }), expect.objectContaining({ id: "c1" })],
      }),
    );
  });

  it("sets a chapter aside without changing its stable content", async () => {
    const onChange = vi.fn();
    const view = renderWorkspace({
      manuscript,
      figures,
      onChange,
      focus: false,
      onFocus: vi.fn(),
      viewportMode: "wide",
      binderOpen: true,
      inspectorOpen: true,
    });
    const binder = within(within(view.container).getByRole("complementary", { name: "Kapitel" }));
    fireEvent.click(binder.getByRole("button", { name: "Kapitelaktionen: Prolog" }));
    const actions = within(await screen.findByRole("menu", { name: "Kapitelaktionen: Prolog" }));
    fireEvent.click(actions.getByRole("menuitem", { name: "Aus dem Buch nehmen" }));

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        chapters: [{ ...manuscript.chapters[0], inBook: false }],
      }),
    );
  });

  it("opens the chapter trash when the public navigation token changes", async () => {
    const trashed: Manuscript = {
      chapters: [],
      trash: [
        {
          chapter: { ...manuscript.chapters[0], inBook: false },
          deletedAt: "2026-09-19T10:00:00.000Z",
          originalFolderPath: [],
          treeItem: { id: "tree-c1", kind: "chapter", chapterId: "c1", position: 0 },
        },
      ],
    };
    const view = renderWorkspace({
      manuscript: trashed,
      figures,
      onChange: vi.fn(),
      focus: false,
      onFocus: vi.fn(),
      viewportMode: "wide",
      binderOpen: true,
      inspectorOpen: true,
      openChapterTrashToken: 0,
    });
    const opened = vi.fn();
    view.rerender(
      <TestProviders>
        <TextWorkspace
          manuscript={trashed}
          figures={figures}
          onChange={vi.fn()}
          focus={false}
          onFocus={vi.fn()}
          viewportMode="wide"
          binderOpen
          inspectorOpen
          openChapterTrashToken={1}
          onChapterTrashOpened={opened}
        />
      </TestProviders>,
    );
    expect(await screen.findByRole("dialog", { name: "Papierkorb" })).toBeVisible();
    // The app takes its request back with this, so a manuscript shown again opens no trash.
    expect(opened).toHaveBeenCalledOnce();
  });

  it.each([
    ["de", "Weitere Aktionen", "Manuskript als Markdown", "Quiltor-Manuskript-"],
    ["en", "More actions", "Manuscript as Markdown", "Quiltor-Manuscript-"],
  ])("names the markdown export in the interface language %s (T-299)", async (...row) => {
    const [locale, more, action, name] = row;
    localStorage.setItem(uiLocaleStorageKey, locale);
    try {
      const save = vi
        .spyOn(quiltorClient.platform.files, "save")
        .mockResolvedValue({ status: "saved" });
      renderWorkspace({
        manuscript,
        figures,
        onChange: vi.fn(),
        focus: false,
        onFocus: vi.fn(),
        viewportMode: "wide",
      });
      fireEvent.click(screen.getByRole("button", { name: more }));
      fireEvent.click(await screen.findByRole("menuitem", { name: action }));
      await waitFor(() => expect(save).toHaveBeenCalledOnce());
      expect(save.mock.calls[0][0]).toMatch(new RegExp(`^${name}[0-9-]{10}\\.md$`));
      save.mockRestore();
    } finally {
      localStorage.removeItem(uiLocaleStorageKey);
    }
  });

  it("excludes set-aside chapters from the full markdown export", async () => {
    const save = vi
      .spyOn(quiltorClient.platform.files, "save")
      .mockResolvedValue({ status: "saved" });
    renderWorkspace({
      manuscript: {
        chapters: [
          { id: "included", title: "Im Buch", body: "Bleibt im Export", note: "" },
          {
            id: "aside",
            title: "Beiseite",
            body: "Darf nicht im Export stehen",
            note: "",
            inBook: false,
          },
        ],
      },
      figures,
      onChange: vi.fn(),
      focus: false,
      onFocus: vi.fn(),
      viewportMode: "wide",
      binderOpen: true,
      inspectorOpen: true,
    });
    fireEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Manuskript als Markdown" }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    const reader = new FileReader();
    const exported = new Promise<string>((resolve, reject) => {
      reader.addEventListener("load", () => resolve(String(reader.result)));
      reader.addEventListener("error", () => reject(reader.error));
    });
    reader.readAsText(save.mock.calls[0][1]);
    await expect(exported).resolves.toContain("Bleibt im Export");
    await expect(exported).resolves.not.toContain("Darf nicht im Export stehen");
  });

  it("deletes a chapter from the left tab only after confirmation", async () => {
    const onChange = vi.fn();
    const view = renderWorkspace({
      manuscript,
      figures,
      onChange,
      focus: false,
      onFocus: vi.fn(),
      viewportMode: "wide",
      binderOpen: true,
      inspectorOpen: true,
    });
    const binder = within(within(view.container).getByRole("complementary", { name: "Kapitel" }));
    fireEvent.click(binder.getByRole("button", { name: "Kapitelaktionen: Prolog" }));
    const actions = within(await screen.findByRole("menu", { name: "Kapitelaktionen: Prolog" }));
    fireEvent.click(actions.getByRole("menuitem", { name: "Kapitel löschen" }));
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole("button", { name: "Kapitel löschen" }));
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        chapters: [],
        trash: [
          expect.objectContaining({
            chapter: expect.objectContaining({ id: "c1", title: "Prolog" }),
            deletedAt: expect.any(String),
            treeItem: expect.objectContaining({ chapterId: "c1" }),
          }),
        ],
      }),
    );
  });

  it("withdraws the undo notice once the deleted chapter has left the trash", async () => {
    function Stateful() {
      const [value, setValue] = useState(manuscript);
      return (
        <TestProviders>
          <button type="button" onClick={() => setValue((current) => ({ ...current, trash: [] }))}>
            Test-Papierkorb-leeren
          </button>
          <TextWorkspace
            manuscript={value}
            figures={figures}
            onChange={setValue}
            focus={false}
            onFocus={vi.fn()}
            viewportMode="wide"
            binderOpen
            inspectorOpen
          />
        </TestProviders>
      );
    }
    const view = render(<Stateful />);
    const binder = within(within(view.container).getByRole("complementary", { name: "Kapitel" }));
    fireEvent.click(binder.getByRole("button", { name: "Kapitelaktionen: Prolog" }));
    const actions = within(await screen.findByRole("menu", { name: "Kapitelaktionen: Prolog" }));
    fireEvent.click(actions.getByRole("menuitem", { name: "Kapitel löschen" }));
    const dialog = within(await screen.findByRole("alertdialog"));
    fireEvent.click(dialog.getByRole("button", { name: "Kapitel löschen" }));
    expect(await screen.findByText(/Kapitel wurde in den Papierkorb verschoben/)).toBeVisible();
    // The undo button sits in the toast's action slot (right edge), not inline after the text.
    const notice = within(
      screen
        .getByText(/Kapitel wurde in den Papierkorb verschoben/)
        .closest(".design-toast") as HTMLElement,
    );
    expect(notice.getByRole("button", { name: "Rückgängig" }).parentElement).toHaveClass(
      "design-toast__action",
    );

    fireEvent.click(screen.getByRole("button", { name: "Test-Papierkorb-leeren" }));

    expect(
      screen.queryByText(/Kapitel wurde in den Papierkorb verschoben/),
    ).not.toBeInTheDocument();
  });

  it("anchors a flashback without changing the manuscript order", () => {
    const onChange = vi.fn();
    const twoChapters: Manuscript = {
      chapters: [
        { id: "present", title: "Heimkehr", body: "Jetzt.", note: "" },
        { id: "flashback", title: "Rückblende", body: "Damals.", note: "" },
      ],
    };
    function Stateful() {
      const [value, setValue] = useState(twoChapters);
      return (
        <TextWorkspace
          manuscript={value}
          figures={{
            ...figures,
            timeline: [
              { id: "now", title: "Heimkehr", time: 10, position: 1 },
              { id: "past", title: "Früher", time: -20, position: 0 },
            ],
          }}
          onChange={(next) => {
            onChange(next);
            setValue(next);
          }}
          focus={false}
          onFocus={vi.fn()}
          viewportMode="wide"
          binderOpen
          inspectorOpen
        />
      );
    }
    const view = render(
      <TestProviders>
        <Stateful />
      </TestProviders>,
    );
    const binder = within(within(view.container).getByRole("complementary", { name: "Kapitel" }));
    fireEvent.click(binder.getByRole("button", { name: /Rückblende/ }));
    // Story time is controlled on the right; the left only says which chapter is meant.
    const controls = within(within(view.container).getByRole("complementary", { name: "Details" }));
    fireEvent.click(
      requireValue(
        controls.getByText("Handlungszeit").closest("summary"),
        "Story-time summary missing",
      ),
    );
    fireEvent.click(controls.getByRole("radio", { name: "Zeitpunkt" }));

    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        chapters: [
          expect.objectContaining({ id: "present" }),
          expect.objectContaining({
            id: "flashback",
            storyTime: { startMomentId: "past" },
          }),
        ],
      }),
    );
  });

  it.each([
    { name: "a second chapter", chapters: manuscript.chapters, button: "Neues Kapitel" },
    { name: "the first chapter", chapters: [], button: "Erstes Kapitel anlegen" },
  ])("gives $name an empty title and puts the focus in the title field", ({ chapters, button }) => {
    let latest: Manuscript = { chapters };
    function Stateful() {
      const [value, setValue] = useState<Manuscript>(latest);
      latest = value;
      return (
        <TextWorkspace
          manuscript={value}
          figures={figures}
          onChange={setValue}
          focus={false}
          onFocus={vi.fn()}
          viewportMode="wide"
          binderOpen
          inspectorOpen
        />
      );
    }
    const view = render(
      <TestProviders>
        <Stateful />
      </TestProviders>,
    );
    const rendered = within(view.container);
    fireEvent.click(rendered.getByRole("button", { name: button }));

    expect(latest.chapters).toHaveLength(chapters.length + 1);
    expect(latest.chapters.at(-1)?.title).toBe("");
    const title = rendered.getByLabelText("Kapiteltitel");
    expect(title).toHaveValue("");
    expect(title).toHaveFocus();
    const binder = within(rendered.getByRole("complementary", { name: "Kapitel" }));
    expect(binder.getByText("Ohne Titel")).toBeInTheDocument();
    expect(view.container).not.toHaveTextContent(/Kapitel \d/);
  });
});

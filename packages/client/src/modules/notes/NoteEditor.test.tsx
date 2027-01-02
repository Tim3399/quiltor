import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { EditorView } from "@codemirror/view";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import type { NoteReference } from "../../shared";
import { editorViewOf } from "../../test/editorViewOf";
import type { WorldReferenceCandidate } from "../world-references";
import { NoteEditor } from "./NoteEditor";
import { NoteReferenceProvider } from "./NoteReferenceContext";

afterEach(cleanup);

const harbour: WorldReferenceCandidate = {
  id: "place:harbour",
  target: { kind: "place", id: "harbour" },
  label: "Hafen",
  detail: "Ort",
  keywords: [],
  workspace: "places",
  cardKind: "ort",
};
const castle: WorldReferenceCandidate = {
  id: "place:castle",
  target: { kind: "place", id: "castle" },
  label: "Burg",
  detail: "Ort",
  keywords: [],
  workspace: "places",
  cardKind: "ort",
};
const unnamed: WorldReferenceCandidate = {
  ...harbour,
  id: "place:unnamed",
  target: { kind: "place", id: "unnamed" },
  label: " ",
};

function renderNote(
  editor: React.ReactNode,
  candidates: readonly WorldReferenceCandidate[] = [],
  onOpenReference = vi.fn(),
) {
  return render(
    <I18nProvider>
      <NoteReferenceProvider candidates={candidates} onOpenReference={onOpenReference}>
        {editor}
      </NoteReferenceProvider>
    </I18nProvider>,
  );
}

function replaceText(view: EditorView, text: string) {
  act(() => {
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
      selection: { anchor: text.length },
      userEvent: "input",
    });
  });
}

describe("NoteEditor", () => {
  const focus = {
    openLabel: "Im Fokus öffnen",
    title: "Notiz · Hafen",
    closeLabel: "Zurück zum Hafen",
    editorLabel: "Notiz für Hafen",
  };

  it("edits the author-owned string without creating a second document", () => {
    const onChange = vi.fn();
    renderNote(
      <NoteEditor
        owner={{ kind: "chapter", id: "c1" }}
        label="Notiz"
        value="Bestehender Gedanke"
        onChange={onChange}
      />,
    );
    const editor = screen.getByRole("textbox", { name: "Notiz" });
    const view = editorViewOf(editor);
    expect(view.state.doc.toString()).toBe("Bestehender Gedanke");
    replaceText(view, "Weitergedacht");
    expect(onChange).toHaveBeenCalledWith("Weitergedacht", [], []);
    expect(editor.closest("[data-note-owner]")).toHaveAttribute("data-note-owner", "chapter:c1");
    fireEvent.click(screen.getByText("Notiz", { selector: "label" }));
    expect(editor).toHaveFocus();
  });

  // T-161: new marks that arrive between a native selection and its `selectionchange` must not
  // put the next keystroke in front of the text.
  it("keeps a native selection it has not read yet when new marks arrive", () => {
    const note = (marks: React.ComponentProps<typeof NoteEditor>["marks"]) => (
      <I18nProvider>
        <NoteReferenceProvider candidates={[]} onOpenReference={vi.fn()}>
          <NoteEditor
            owner={{ kind: "chapter", id: "c1" }}
            label="Notiz"
            value="Anfang Ende"
            marks={marks}
            onChange={vi.fn()}
          />
        </NoteReferenceProvider>
      </I18nProvider>
    );
    const { rerender } = render(note(undefined));
    const view = editorViewOf(screen.getByRole("textbox", { name: "Notiz" }));
    view.focus();
    const text = view.contentDOM.querySelector(".cm-line")?.firstChild;
    if (!text) throw new Error("text node missing");
    document.getSelection()?.setBaseAndExtent(text, 0, text, 11);

    rerender(note([{ from: 7, to: 11, kind: "bold" }]));
    document.dispatchEvent(new Event("selectionchange"));
    view.dispatch(view.state.replaceSelection("Neu"));

    expect(view.state.doc.toString()).toBe("Neu");
  });

  // F-161: the note editor needs the same hold, or a held-back Android key is lost here.
  it("leaves the selection alone while a held-back Backspace is unread", () => {
    const note = (marks: React.ComponentProps<typeof NoteEditor>["marks"]) => (
      <I18nProvider>
        <NoteReferenceProvider candidates={[]} onOpenReference={vi.fn()}>
          <NoteEditor
            owner={{ kind: "chapter", id: "c1" }}
            label="Notiz"
            value="Anfang Ende"
            marks={marks}
            onChange={vi.fn()}
          />
        </NoteReferenceProvider>
      </I18nProvider>
    );
    const { rerender } = render(note(undefined));
    const view = editorViewOf(screen.getByRole("textbox", { name: "Notiz" }));
    view.focus();
    const text = view.contentDOM.querySelector(".cm-line")?.firstChild;
    if (!text) throw new Error("text node missing");
    view.contentDOM.dispatchEvent(
      new InputEvent("beforeinput", { inputType: "deleteContentBackward", bubbles: true }),
    );
    text.nodeValue = "AnfangEnde";
    document.getSelection()?.setBaseAndExtent(text, 6, text, 6);
    const update = vi.spyOn(view, "update");

    rerender(note([{ from: 0, to: 6, kind: "bold" }]));

    expect(update).toHaveBeenCalled();
    expect(update.mock.calls.some(([trs]) => trs.some((tr) => tr.selection))).toBe(false);
  });

  it("reports an edit to the newest onChange, not the one from the first render", () => {
    const first = vi.fn();
    const second = vi.fn();
    const note = (onChange: () => void) => (
      <NoteEditor
        owner={{ kind: "chapter", id: "c1" }}
        label="Notiz"
        value="Alt"
        onChange={onChange}
      />
    );
    const view = renderNote(note(first));
    view.rerender(
      <I18nProvider>
        <NoteReferenceProvider candidates={[]} onOpenReference={vi.fn()}>
          {note(second)}
        </NoteReferenceProvider>
      </I18nProvider>,
    );
    replaceText(editorViewOf(screen.getByRole("textbox", { name: "Notiz" })), "Neu");
    expect(second).toHaveBeenCalledWith("Neu", [], []);
    expect(first).not.toHaveBeenCalled();
  });

  it("stores bold, italic and headings as ranges beside unchanged plain text", () => {
    const onChange = vi.fn();
    renderNote(
      <NoteEditor
        owner={{ kind: "chapter", id: "c1" }}
        label="Notiz"
        value={"Titel\nMara"}
        onChange={onChange}
      />,
    );
    const editor = screen.getByRole("textbox", { name: "Notiz" });
    const view = editorViewOf(editor);
    act(() => view.dispatch({ selection: { anchor: 6, head: 10 } }));
    const boldButton = screen.getByRole("button", { name: "Fett" });
    expect(boldButton).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(boldButton);
    expect(boldButton).toHaveAttribute("aria-pressed", "true");
    expect(onChange).toHaveBeenLastCalledWith(
      "Titel\nMara",
      [],
      [{ from: 6, to: 10, kind: "bold" }],
    );

    act(() => view.dispatch({ selection: { anchor: 2 } }));
    fireEvent.click(screen.getByRole("button", { name: "Überschrift" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Überschrift 2" }));
    expect(screen.getByRole("button", { name: "Überschrift" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Überschrift" }));
    expect(screen.getByRole("menuitem", { name: "Überschrift 2" })).toHaveAttribute(
      "aria-current",
      "true",
    );
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Überschrift 2" }), {
      key: "Escape",
    });
    expect(onChange).toHaveBeenLastCalledWith(
      "Titel\nMara",
      [],
      [
        { from: 0, to: 5, kind: "heading", level: 2 },
        { from: 6, to: 10, kind: "bold" },
      ],
    );

    act(() => view.dispatch({ selection: { anchor: 6, head: 10 } }));
    fireEvent.click(screen.getByRole("button", { name: "Kursiv" }));
    expect(onChange).toHaveBeenLastCalledWith(
      "Titel\nMara",
      [],
      [
        { from: 0, to: 5, kind: "heading", level: 2 },
        { from: 6, to: 10, kind: "bold" },
        { from: 6, to: 10, kind: "italic" },
      ],
    );
    expect(screen.getByRole("heading", { level: 2, name: "Titel" })).toBeInTheDocument();
    expect(view.state.doc.toString()).toBe("Titel\nMara");
  });

  it("maps formatting and references through the same text edit", () => {
    const onChange = vi.fn();
    renderNote(
      <NoteEditor
        owner={{ kind: "chapter", id: "c1" }}
        label="Notiz"
        value="Mara"
        references={[{ id: "ref-1", target: harbour.target, from: 0, to: 4, surface: "Mara" }]}
        marks={[{ from: 0, to: 4, kind: "bold" }]}
        onChange={onChange}
      />,
      [harbour],
    );
    const view = editorViewOf(screen.getByRole("textbox", { name: "Notiz" }));
    act(() =>
      view.dispatch({
        changes: { from: 0, insert: "X" },
        selection: { anchor: 1 },
        userEvent: "input",
      }),
    );
    expect(onChange).toHaveBeenLastCalledWith(
      "XMara",
      [expect.objectContaining({ id: "ref-1", from: 1, to: 5, surface: "Mara" })],
      [{ from: 1, to: 5, kind: "bold" }],
    );
  });

  it("does not publish a heading no-op for an empty note", () => {
    const onChange = vi.fn();
    renderNote(
      <NoteEditor
        owner={{ kind: "chapter", id: "c1" }}
        label="Notiz"
        value=""
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Überschrift" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Überschrift 1" }));

    expect(onChange).not.toHaveBeenCalled();
  });

  it("renders persisted formatting in both inline and focus editors", async () => {
    renderNote(
      <NoteEditor
        owner={{ kind: "place", id: "harbour" }}
        label="Notiz"
        value={"Titel\nMara"}
        marks={[
          { from: 0, to: 5, kind: "heading", level: 1 },
          { from: 6, to: 10, kind: "italic" },
        ]}
        onChange={vi.fn()}
        focus={focus}
      />,
    );
    const inline = screen.getByRole("textbox", { name: "Notiz" }).closest(".cm-editor");
    expect(inline?.querySelector(".note-mark--heading-1")).toHaveTextContent("Titel");
    expect(inline?.querySelector(".note-mark--italic")).toHaveTextContent("Mara");

    fireEvent.click(screen.getByRole("button", { name: "Im Fokus öffnen" }));
    const focused = screen.getByRole("textbox", { name: "Notiz für Hafen" }).closest(".cm-editor");
    await waitFor(() =>
      expect(focused?.querySelector(".note-mark--heading-1")).toHaveTextContent("Titel"),
    );
    expect(focused?.querySelector(".note-mark--italic")).toHaveTextContent("Mara");
  });

  it("requests focus for the same stable owner", () => {
    const onFocusRequest = vi.fn();
    renderNote(
      <NoteEditor
        owner={{ kind: "place", id: "harbour" }}
        label="Notiz"
        value=""
        onChange={vi.fn()}
        focus={focus}
        onFocusRequest={onFocusRequest}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Im Fokus öffnen" });
    expect(trigger.querySelector(".lucide-focus")).toBeInTheDocument();
    expect(trigger.querySelector(".lucide-maximize-2")).not.toBeInTheDocument();
    fireEvent.click(trigger);
    expect(onFocusRequest).toHaveBeenCalledWith({ kind: "place", id: "harbour" });
  });

  it("closes the focus surface when the editor moves to another owner", () => {
    const note = (id: string) => (
      <NoteEditor
        owner={{ kind: "place", id }}
        label="Notiz"
        value=""
        onChange={vi.fn()}
        focus={focus}
      />
    );
    const view = renderNote(note("harbour"));
    fireEvent.click(screen.getByRole("button", { name: "Im Fokus öffnen" }));
    expect(screen.getByRole("dialog", { name: "Notiz · Hafen" })).toBeInTheDocument();

    view.rerender(
      <I18nProvider>
        <NoteReferenceProvider candidates={[]} onOpenReference={vi.fn()}>
          {note("castle")}
        </NoteReferenceProvider>
      </I18nProvider>,
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("edits the same controlled note in a nearly full focus surface", async () => {
    function ControlledNote() {
      const [value, setValue] = useState("Alter Gedanke");
      const [references, setReferences] = useState<NoteReference[]>([]);
      return (
        <NoteEditor
          owner={{ kind: "place", id: "harbour" }}
          label="Notiz"
          value={value}
          references={references}
          onChange={(nextValue, nextReferences) => {
            setValue(nextValue);
            setReferences(nextReferences);
          }}
          focus={focus}
        />
      );
    }

    renderNote(<ControlledNote />);
    fireEvent.click(screen.getByRole("button", { name: "Im Fokus öffnen" }));

    const dialog = screen.getByRole("dialog", { name: "Notiz · Hafen" });
    expect(dialog).toHaveClass("ui-dialog--focus");
    expect(screen.getAllByRole("button", { name: "Zurück zum Hafen" })).toHaveLength(1);
    expect(dialog.querySelector("[data-note-owner]")).toHaveAttribute(
      "data-note-owner",
      "place:harbour",
    );
    const focusedEditor = screen.getByRole("textbox", { name: "Notiz für Hafen" });
    expect(editorViewOf(focusedEditor).state.doc.toString()).toBe("Alter Gedanke");
    replaceText(editorViewOf(focusedEditor), "Neuer Gedanke");
    expect(screen.getAllByRole("textbox")).toHaveLength(2);
    await waitFor(() =>
      expect(
        editorViewOf(screen.getByRole("textbox", { name: "Notiz" })).state.doc.toString(),
      ).toBe("Neuer Gedanke"),
    );
  });

  it("keeps focus-mode reference completion inside the modal accessibility tree", async () => {
    renderNote(
      <NoteEditor
        owner={{ kind: "place", id: "harbour" }}
        label="Notiz"
        value=""
        onChange={vi.fn()}
        focus={focus}
      />,
      [harbour],
    );
    fireEvent.click(screen.getByRole("button", { name: "Im Fokus öffnen" }));
    const dialog = screen.getByRole("dialog", { name: "Notiz · Hafen" });
    const editor = screen.getByRole("textbox", { name: "Notiz für Hafen" });
    const view = editorViewOf(editor);
    act(() => view.focus());
    replaceText(view, "@Haf");

    expect(dialog).toContainElement(
      await screen.findByRole("listbox", { name: "Referenz auswählen" }),
    );
  });

  it("closes with Escape and restores focus to the owning note action", async () => {
    renderNote(
      <NoteEditor
        owner={{ kind: "place", id: "harbour" }}
        label="Notiz"
        value=""
        onChange={vi.fn()}
        focus={focus}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Im Fokus öffnen" });
    expect(trigger.closest(".ui-field__header")).toContainElement(
      screen.getByText("Notiz", { selector: "label" }),
    );
    fireEvent.click(trigger);
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Notiz für Hafen" })).toHaveFocus(),
    );

    fireEvent.keyDown(document, { key: "Escape" });

    expect(screen.queryByRole("dialog", { name: "Notiz · Hafen" })).not.toBeInTheDocument();
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("offers world references by keyboard and inserts text plus a stable ID range", async () => {
    const onChange = vi.fn();
    renderNote(
      <NoteEditor
        owner={{ kind: "chapter", id: "c1" }}
        label="Notiz"
        value=""
        onChange={onChange}
      />,
      [unnamed, harbour, castle],
    );
    const textbox = screen.getByRole("textbox", { name: "Notiz" });
    const view = editorViewOf(textbox);
    act(() => view.focus());
    replaceText(view, "@");
    expect(await screen.findByRole("listbox", { name: "Referenz auswählen" })).toBeVisible();

    fireEvent.keyDown(textbox, { key: "ArrowDown" });
    fireEvent.keyDown(textbox, { key: "Enter" });

    expect(view.state.doc.toString()).toBe("Burg");
    expect(onChange).toHaveBeenLastCalledWith(
      "Burg",
      [
        expect.objectContaining({
          id: expect.any(String),
          target: { kind: "place", id: "castle" },
          from: 0,
          to: 4,
          surface: "Burg",
        }),
      ],
      [],
    );
    expect(screen.queryByRole("listbox", { name: "Referenz auswählen" })).not.toBeInTheDocument();
  });

  it.each([
    ["ArrowUp from the first to the last", ["ArrowUp"], "Turm"],
    ["ArrowUp back to the one before", ["ArrowDown", "ArrowDown", "ArrowUp"], "Burg"],
    ["ArrowDown past the last to the first", ["ArrowDown", "ArrowDown", "ArrowDown"], "Hafen"],
  ])("goes through the offered references with %s", async (_, keys, taken) => {
    const tower = {
      ...castle,
      id: "place:tower",
      target: { kind: "place" as const, id: "tower" },
      label: "Turm",
    };
    renderNote(
      <NoteEditor
        owner={{ kind: "chapter", id: "c1" }}
        label="Notiz"
        value=""
        onChange={vi.fn()}
      />,
      [harbour, castle, tower],
    );
    const textbox = screen.getByRole("textbox", { name: "Notiz" });
    const view = editorViewOf(textbox);
    act(() => view.focus());
    replaceText(view, "@");
    expect(await screen.findByRole("listbox", { name: "Referenz auswählen" })).toBeVisible();

    for (const key of [...keys, "Enter"]) fireEvent.keyDown(textbox, { key });

    expect(view.state.doc.toString()).toBe(taken);
  });

  it("takes the offered reference with Tab as with Enter", async () => {
    renderNote(
      <NoteEditor
        owner={{ kind: "chapter", id: "c1" }}
        label="Notiz"
        value=""
        onChange={vi.fn()}
      />,
      [harbour, castle],
    );
    const textbox = screen.getByRole("textbox", { name: "Notiz" });
    const view = editorViewOf(textbox);
    act(() => view.focus());
    replaceText(view, "@");
    expect(await screen.findByRole("listbox", { name: "Referenz auswählen" })).toBeVisible();

    fireEvent.keyDown(textbox, { key: "ArrowDown" });
    fireEvent.keyDown(textbox, { key: "Tab" });

    expect(view.state.doc.toString()).toBe("Burg");
    expect(screen.queryByRole("listbox", { name: "Referenz auswählen" })).not.toBeInTheDocument();
  });

  it.each([1, 2, 3])("sets a level %i heading by keyboard", (level) => {
    const onChange = vi.fn();
    renderNote(
      <NoteEditor
        owner={{ kind: "chapter", id: "c1" }}
        label="Notiz"
        value={"Titel\nMara"}
        onChange={onChange}
      />,
    );
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Notiz" }), {
      key: String(level),
      ctrlKey: true,
      altKey: true,
    });
    expect(onChange).toHaveBeenLastCalledWith(
      "Titel\nMara",
      [],
      [{ from: 0, to: 5, kind: "heading", level }],
    );
  });

  it("closes reference completion with Escape without changing the note", async () => {
    renderNote(
      <NoteEditor
        owner={{ kind: "chapter", id: "c1" }}
        label="Notiz"
        value=""
        onChange={vi.fn()}
      />,
      [harbour],
    );
    const textbox = screen.getByRole("textbox", { name: "Notiz" });
    const view = editorViewOf(textbox);
    act(() => view.focus());
    replaceText(view, "@Haf");
    expect(await screen.findByRole("option", { name: /Hafen/ })).toBeVisible();
    fireEvent.keyDown(textbox, { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "Referenz auswählen" })).not.toBeInTheDocument();
    expect(view.state.doc.toString()).toBe("@Haf");
  });

  it("uses local option IDs when a valid imported target ID contains whitespace", async () => {
    const imported = {
      ...harbour,
      id: "place:harbour east",
      target: { kind: "place" as const, id: "harbour east" },
    };
    renderNote(
      <NoteEditor
        owner={{ kind: "chapter", id: "c1" }}
        label="Notiz"
        value=""
        onChange={vi.fn()}
      />,
      [imported],
    );
    const textbox = screen.getByRole("textbox", { name: "Notiz" });
    const view = editorViewOf(textbox);
    act(() => view.focus());
    replaceText(view, "@Haf");

    const option = await screen.findByRole("option", { name: /Hafen/ });
    expect(option.id).toMatch(/-option-0$/);
    expect(option.id).not.toContain("harbour east");
    expect(textbox).not.toHaveAttribute("aria-expanded");
    expect(textbox).toHaveAttribute("aria-controls", option.closest('[role="listbox"]')?.id);
    expect(textbox).toHaveAttribute("aria-activedescendant", option.id);
  });

  it("invalidates a reference edited inside its visible surface", () => {
    const onChange = vi.fn();
    const reference: NoteReference = {
      id: "ref-1",
      target: harbour.target,
      from: 0,
      to: 5,
      surface: "Hafen",
    };
    renderNote(
      <NoteEditor
        owner={{ kind: "chapter", id: "c1" }}
        label="Notiz"
        value="Hafen"
        references={[reference]}
        onChange={onChange}
      />,
      [harbour],
    );
    const view = editorViewOf(screen.getByRole("textbox", { name: "Notiz" }));
    act(() =>
      view.dispatch({
        changes: { from: 2, insert: "x" },
        selection: { anchor: 3 },
        userEvent: "input",
      }),
    );
    expect(onChange).toHaveBeenLastCalledWith("Haxfen", [], []);
  });

  it("keeps the author text but resolves a renamed target by its stable ID", () => {
    const onOpenReference = vi.fn();
    const renamed = { ...harbour, label: "Nordhafen" };
    renderNote(
      <NoteEditor
        owner={{ kind: "chapter", id: "c1" }}
        label="Notiz"
        value="Hafen"
        references={[{ id: "ref-1", target: harbour.target, from: 0, to: 5, surface: "Hafen" }]}
        onChange={vi.fn()}
      />,
      [renamed],
      onOpenReference,
    );
    expect(editorViewOf(screen.getByRole("textbox", { name: "Notiz" })).state.doc.toString()).toBe(
      "Hafen",
    );
    fireEvent.click(screen.getByRole("button", { name: "Nordhafen" }));
    expect(onOpenReference).toHaveBeenCalledWith({ kind: "place", id: "harbour" });
  });

  it("marks a missing target while preserving reference identity and pasted paragraphs", () => {
    const onChange = vi.fn();
    const onOpenReference = vi.fn();
    const reference: NoteReference = {
      id: "ref-missing",
      target: harbour.target,
      from: 0,
      to: 5,
      surface: "Hafen",
    };
    renderNote(
      <NoteEditor
        owner={{ kind: "chapter", id: "c1" }}
        label="Notiz"
        value="Hafen"
        references={[reference]}
        onChange={onChange}
      />,
      [],
      onOpenReference,
    );
    const unavailable = screen.getByRole("button", {
      name: "„Hafen“ – Ziel nicht verfügbar",
    });
    expect(unavailable).toBeDisabled();
    fireEvent.click(unavailable);
    expect(onOpenReference).not.toHaveBeenCalled();
    const view = editorViewOf(screen.getByRole("textbox", { name: "Notiz" }));
    const copied = view.state.sliceDoc(0, 5);
    act(() =>
      view.dispatch({
        changes: { from: 5, insert: `\n\n${copied}\nNeuer Absatz.` },
        userEvent: "input.paste",
      }),
    );
    expect(onChange).toHaveBeenLastCalledWith("Hafen\n\nHafen\nNeuer Absatz.", [reference], []);
  });

  it("keeps externally updated reference metadata on the next text edit", () => {
    const onChange = vi.fn();
    function MetadataNote() {
      const [value, setValue] = useState("Hafen");
      const [references, setReferences] = useState<NoteReference[]>([
        {
          id: "ref-1",
          target: harbour.target,
          from: 0,
          to: 5,
          surface: "Hafen",
          source: "old",
        },
      ]);
      return (
        <>
          <button
            type="button"
            onClick={() =>
              setReferences((current) =>
                current.map((reference) => ({ ...reference, source: "new" })),
              )
            }
          >
            Metadaten aktualisieren
          </button>
          <NoteEditor
            owner={{ kind: "chapter", id: "c1" }}
            label="Notiz"
            value={value}
            references={references}
            onChange={(nextValue, nextReferences, nextMarks) => {
              onChange(nextValue, nextReferences, nextMarks);
              setValue(nextValue);
              setReferences(nextReferences);
            }}
          />
        </>
      );
    }

    renderNote(<MetadataNote />, [harbour]);
    fireEvent.click(screen.getByRole("button", { name: "Metadaten aktualisieren" }));
    const view = editorViewOf(screen.getByRole("textbox", { name: "Notiz" }));
    act(() =>
      view.dispatch({
        changes: { from: view.state.doc.length, insert: "!" },
        userEvent: "input",
      }),
    );
    expect(onChange).toHaveBeenLastCalledWith(
      "Hafen!",
      [expect.objectContaining({ id: "ref-1", source: "new" })],
      [],
    );
  });

  it("keeps reference completion above the modal focus surface", () => {
    const css = readFileSync(
      join(process.cwd(), "packages/client/src/modules/notes/NoteEditor.css"),
      "utf8",
    );
    expect(css).toMatch(
      /\.note-reference-popover\s*\{[^}]*z-index:\s*calc\(var\(--z-modal\) \+ var\(--z-local\)\);/s,
    );
  });

  it("keeps long inline notes scrollable and fills a vertically resized editor", () => {
    const css = readFileSync(
      join(process.cwd(), "packages/client/src/modules/notes/NoteEditor.css"),
      "utf8",
    );
    expect(css).toMatch(
      /\.note-editor__control\s*\{[^}]*height:\s*var\(--space-48\);[^}]*overflow:\s*hidden;[^}]*resize:\s*vertical;/s,
    );
    expect(css).toMatch(
      /\.note-editor--comfortable \.note-editor__control\s*\{[^}]*height:\s*var\(--space-88\);/s,
    );
    expect(css).toMatch(/\.note-editor__control \.cm-editor\s*\{[^}]*height:\s*100%;/s);
    expect(css).toMatch(/\.note-editor__control \.cm-content\s*\{[^}]*min-height:\s*100%;/s);
  });
});

// T-159 (F-159-1): every transaction makes CodeMirror drop a DOM selection it has not read
// yet, so a re-render that changes nothing must not reach the view, even when the optional
// marks and references fall back to their defaults.
describe("NoteEditor re-render", () => {
  it("sends the view no transaction when it re-renders with unchanged props", () => {
    const editor = () => (
      <NoteEditor
        owner={{ kind: "place", id: "harbour" }}
        label="Notiz"
        value="Der Morgen lag still."
        onChange={vi.fn()}
      />
    );
    const view = renderNote(editor());
    const update = vi.spyOn(editorViewOf(screen.getByRole("textbox", { name: "Notiz" })), "update");

    view.rerender(
      <I18nProvider>
        <NoteReferenceProvider candidates={[]} onOpenReference={vi.fn()}>
          {editor()}
        </NoteReferenceProvider>
      </I18nProvider>,
    );
    view.rerender(
      <I18nProvider>
        <NoteReferenceProvider candidates={[]} onOpenReference={vi.fn()}>
          {editor()}
        </NoteReferenceProvider>
      </I18nProvider>,
    );

    expect(update).toHaveBeenCalledTimes(0);
  });
});

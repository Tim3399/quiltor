import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../../i18n";
import type { WorldInfo } from "../model";
import { WorldGate } from "./WorldGate";

afterEach(cleanup);

function world(id: string, title = `Welt ${id}`): WorldInfo {
  return {
    id,
    title,
    backupUrl: "",
    updated: "2026-08-23T12:00:00.000Z",
  };
}

function renderGate(
  worlds: WorldInfo[],
  overrides: Partial<ComponentProps<typeof WorldGate>> = {},
) {
  const props: ComponentProps<typeof WorldGate> = {
    worlds,
    theme: "system",
    onTheme: vi.fn(),
    onOpen: vi.fn().mockResolvedValue(undefined),
    onCreate: vi.fn().mockResolvedValue(undefined),
    onDelete: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  render(
    <I18nProvider>
      <WorldGate {...props} />
    </I18nProvider>,
  );
  return props;
}

describe("WorldGate", () => {
  it("offers DOCX manuscript import as a new-project flow at project selection", () => {
    const onOpen = vi.fn().mockResolvedValue(undefined);
    renderGate([world("paper")], {
      onOpen,
      onProjectImported: vi.fn().mockResolvedValue(undefined),
    });

    fireEvent.click(screen.getByRole("button", { name: "Importieren" }));
    fireEvent.click(screen.getByRole("button", { name: "Manuskript" }));

    expect(screen.getByRole("dialog", { name: "Manuskript importieren" })).toBeInTheDocument();
    expect(screen.getByText(/neues Projekt erstellt/i)).toBeInTheDocument();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("offers project import at project selection without opening an existing world", () => {
    const onOpen = vi.fn().mockResolvedValue(undefined);
    renderGate([world("paper")], {
      onOpen,
      onProjectImported: vi.fn().mockResolvedValue(undefined),
    });
    fireEvent.click(screen.getByRole("button", { name: "Importieren" }));
    fireEvent.click(screen.getByRole("button", { name: "Projekt" }));
    expect(screen.getByRole("dialog", { name: "Quiltor-Projekt importieren" })).toBeInTheDocument();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("offers a single import button that explains both choices", () => {
    renderGate([world("paper")], { onProjectImported: vi.fn().mockResolvedValue(undefined) });

    expect(screen.queryByRole("button", { name: "Manuskript importieren" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Projekt importieren" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Importieren" }));

    const choice = screen.getByRole("dialog", { name: "Was möchtest du importieren?" });
    expect(choice).toHaveTextContent("Word, Markdown");
    expect(choice).toHaveTextContent("Quiltor-Export mit allem");
  });

  it("opens creation as a separate sheet and creates only after submission", () => {
    const onCreate = vi.fn().mockResolvedValue(undefined);
    renderGate([], { onCreate });
    expect(screen.queryByRole("dialog", { name: "Neue Welt" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Neue Welt" }));
    expect(screen.getByRole("dialog", { name: "Neue Welt" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Schließen" })).toBeInTheDocument();
    expect(onCreate).not.toHaveBeenCalled();
    fireEvent.change(screen.getByPlaceholderText("Der letzte Garten"), {
      target: { value: "Testwelt" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Welt erstellen" }));
    expect(onCreate).toHaveBeenCalledWith("Testwelt", "");
  });

  it("renames a world from its entry by keyboard, and says why when the server refuses", async () => {
    const onRename = vi
      .fn()
      .mockRejectedValueOnce(new Error("refused"))
      .mockResolvedValue(undefined);
    renderGate([world("paper", "Alter Titel")], { onRename });
    const edit = screen.getByRole("button", { name: "Alter Titel – Welt umbenennen" });
    edit.focus();
    fireEvent.click(edit);
    const dialog = screen.getByRole("dialog", { name: "Welt umbenennen" });
    const field = within(dialog).getByRole("textbox");
    expect(field).toHaveValue("Alter Titel");
    expect(field).toHaveFocus();
    const submit = within(dialog).getByRole("button", { name: "Umbenennen" });
    fireEvent.change(field, { target: { value: "  " } });
    expect(submit).toBeDisabled();

    fireEvent.change(field, { target: { value: " Neuer Titel " } });
    fireEvent.click(submit);
    expect(await within(dialog).findByRole("alert")).toBeInTheDocument();
    expect(field).toHaveValue(" Neuer Titel ");
    fireEvent.click(submit);
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(onRename).toHaveBeenLastCalledWith("paper", "Neuer Titel");
    expect(edit).toHaveFocus();
  });

  it("creates no world without a title, and keeps a typed one when the sheet is closed", () => {
    const onCreate = vi.fn().mockResolvedValue(undefined);
    renderGate([], { onCreate });
    const title = () => screen.getByPlaceholderText("Der letzte Garten");
    const submit = () => {
      const form = title().closest("form");
      if (!form) throw new Error("The title field has no form");
      fireEvent.submit(form);
    };
    fireEvent.click(screen.getByRole("button", { name: "Neue Welt" }));
    submit();
    fireEvent.change(title(), { target: { value: "  " } });
    submit();
    expect(onCreate).not.toHaveBeenCalled();

    fireEvent.change(title(), { target: { value: "Testwelt" } });
    fireEvent.click(screen.getByRole("button", { name: "Schließen" }));
    expect(screen.queryByRole("dialog", { name: "Neue Welt" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Neue Welt" }));
    expect(title()).toHaveValue("Testwelt");
  });

  it("offers the sync address only where the server syncs with other devices", () => {
    const onCreate = vi.fn().mockResolvedValue(undefined);
    renderGate([], { onCreate, syncAvailable: true });
    fireEvent.click(screen.getByRole("button", { name: "Neue Welt" }));
    fireEvent.change(screen.getByPlaceholderText("Der letzte Garten"), {
      target: { value: "Testwelt" },
    });
    fireEvent.change(screen.getByLabelText("Cloud-Backup (optional)"), {
      target: { value: " https://sync.example.org " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Welt erstellen" }));
    expect(onCreate).toHaveBeenCalledWith("Testwelt", "https://sync.example.org");
    cleanup();

    renderGate([], { syncAvailable: false });
    fireEvent.click(screen.getByRole("button", { name: "Neue Welt" }));
    expect(screen.getByLabelText("Titel der Welt oder des Buches")).toBeInTheDocument();
    expect(screen.queryByLabelText("Cloud-Backup (optional)")).not.toBeInTheDocument();
  });

  it("lets a world's date line break instead of ending in an ellipsis (T-444)", () => {
    renderGate([world("paper")]);

    const card = screen.getByText(/Zuletzt geändert/).closest(".selection-card");
    expect(card).toHaveClass("selection-card--wrap-description");
  });

  it("offers an explicit close action in the creation sheet", () => {
    renderGate([]);
    fireEvent.click(screen.getByRole("button", { name: "Neue Welt" }));
    fireEvent.click(screen.getByRole("button", { name: "Schließen" }));

    expect(screen.queryByRole("dialog", { name: "Neue Welt" })).not.toBeInTheDocument();
  });

  it("opens a world through a spacious selection card while keeping delete independent", () => {
    const onOpen = vi.fn().mockResolvedValue(undefined);
    renderGate([world("paper", "Die Stadt aus Papier")], { onOpen });

    const open = screen.getByRole("button", {
      name: "Die Stadt aus Papier – Welt öffnen",
    });
    const remove = screen.getByRole("button", {
      name: "Die Stadt aus Papier – Welt löschen",
    });
    expect(open.closest(".selection-card")).toHaveClass("selection-card");
    expect(open).not.toContainElement(remove);

    fireEvent.click(remove);
    expect(onOpen).not.toHaveBeenCalled();
    expect(
      screen.getByRole("alertdialog", { name: "Welt in Papierkorb verschieben" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/in den Papierkorb verschoben/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "In Papierkorb verschieben" })).toBeInTheDocument();
  });

  it("undoes only the world that was just moved to trash", async () => {
    const onDelete = vi.fn().mockResolvedValue(undefined);
    const onRestore = vi.fn().mockResolvedValue(undefined);
    renderGate([world("paper", "Die Stadt aus Papier")], {
      onDelete,
      onRestore,
      onLoadTrash: vi.fn().mockResolvedValue(undefined),
      onPurge: vi.fn().mockResolvedValue(undefined),
    });

    fireEvent.click(screen.getByRole("button", { name: "Die Stadt aus Papier – Welt löschen" }));
    fireEvent.click(screen.getByRole("button", { name: "In Papierkorb verschieben" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Rückgängig" })).toBeEnabled());

    fireEvent.click(screen.getByRole("button", { name: "Rückgängig" }));
    await waitFor(() => expect(onRestore).toHaveBeenCalledWith("paper"));
  });

  it.each(["restore", "purge"] as const)(
    "clears stale undo after the same world is %s from trash",
    async (action) => {
      const trashed = {
        ...world("paper", "Die Stadt aus Papier"),
        deletedAt: "2026-08-24T12:00:00Z",
      };
      const onRestore = vi.fn().mockResolvedValue(undefined);
      const onPurge = vi.fn().mockResolvedValue(undefined);
      renderGate([trashed], {
        trash: [trashed],
        onDelete: vi.fn().mockResolvedValue(undefined),
        onLoadTrash: vi.fn().mockResolvedValue(undefined),
        onRestore,
        onPurge,
      });

      fireEvent.click(screen.getByRole("button", { name: "Die Stadt aus Papier – Welt löschen" }));
      fireEvent.click(screen.getByRole("button", { name: "In Papierkorb verschieben" }));
      await screen.findByRole("button", { name: "Rückgängig" });
      fireEvent.click(screen.getByRole("button", { name: "Papierkorb" }));

      if (action === "restore") {
        fireEvent.click(screen.getByRole("button", { name: "Wiederherstellen" }));
        await waitFor(() => expect(onRestore).toHaveBeenCalledWith("paper"));
      } else {
        fireEvent.click(screen.getByRole("button", { name: "Endgültig löschen" }));
        const dialog = screen.getByRole("alertdialog", { name: "Welt endgültig löschen" });
        const purge = within(dialog).getByRole("button", {
          name: "Endgültig löschen – gedrückt halten zum Bestätigen",
        });
        vi.useFakeTimers();
        try {
          fireEvent.pointerDown(purge, { pointerId: 1 });
          await vi.advanceTimersByTimeAsync(1600);
          // The trash entry it was asked for goes along (D-410).
          expect(onPurge).toHaveBeenCalledWith("paper", "2026-08-24T12:00:00Z");
        } finally {
          vi.useRealTimers();
        }
      }

      await waitFor(() =>
        expect(screen.queryByRole("button", { name: "Rückgängig" })).not.toBeInTheDocument(),
      );
    },
  );

  it("offers accessible restore and confirmed permanent deletion from trash", async () => {
    const onLoadTrash = vi.fn().mockResolvedValue(undefined);
    const onRestore = vi.fn().mockResolvedValue(undefined);
    const onPurge = vi.fn().mockResolvedValue(undefined);
    renderGate([], {
      trash: [{ ...world("paper", "Die Stadt aus Papier"), deletedAt: "2026-08-24T12:00:00Z" }],
      onLoadTrash,
      onRestore,
      onPurge,
    });

    fireEvent.click(screen.getByRole("button", { name: "Papierkorb" }));
    expect(onLoadTrash).toHaveBeenCalledOnce();
    expect(screen.getByRole("dialog", { name: "Papierkorb" })).toBeInTheDocument();
    expect(screen.getByText("Die Stadt aus Papier")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Endgültig löschen" }));
    expect(screen.getByRole("alertdialog", { name: "Welt endgültig löschen" })).toBeInTheDocument();
    expect(screen.getByText(/alle lokalen Sicherungen/)).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Endgültig löschen – gedrückt halten zum Bestätigen",
      }),
    );
    expect(onPurge).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Abbrechen" }));
    expect(onPurge).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Wiederherstellen" }));
    expect(onRestore).toHaveBeenCalledWith("paper");
  });

  describe("a world whose file another program holds (T-522)", () => {
    const held = "Wird gerade von einem anderen Programm benutzt";

    it("says so in the list, opens, and offers neither to delete nor to restore", async () => {
      const { onOpen } = renderGate([{ ...world("h", "Gehalten"), held: true }]);
      expect(screen.getByText(held)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Löschen|löschen|Wiederherstellen/ })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: `Gehalten – ${held} – Welt öffnen` }));
      await waitFor(() => expect(onOpen).toHaveBeenCalledWith("h"));
    });

    it("says so in the trash, where nothing can be done with it until it is free", () => {
      const deletedAt = "2026-08-24T12:00:00Z";
      renderGate([], {
        trash: [
          { ...world("h", "Gehalten"), deletedAt, held: true },
          { ...world("f", "Frei"), deletedAt },
        ],
        onLoadTrash: vi.fn().mockResolvedValue(undefined),
        onRestore: vi.fn().mockResolvedValue(undefined),
        onPurge: vi.fn().mockResolvedValue(undefined),
      });
      fireEvent.click(screen.getByRole("button", { name: "Papierkorb" }));
      const [first, second] = within(
        screen.getByRole("dialog", { name: "Papierkorb" }),
      ).getAllByRole("listitem");
      expect(within(first).getByText(held)).toBeInTheDocument();
      for (const name of ["Wiederherstellen", "Endgültig löschen"]) {
        expect(within(first).getByRole("button", { name })).toBeDisabled();
        expect(within(second).getByRole("button", { name })).toBeEnabled();
      }
      expect(within(second).queryByText(held)).toBeNull();
    });
  });

  describe("a permanent removal that stopped halfway (T-435)", () => {
    const trashed = (id: string, extra: Partial<WorldInfo> = {}) => ({
      ...world(id, `Welt ${id}`),
      deletedAt: "2026-08-24T12:00:00Z",
      ...extra,
    });
    const openTrash = () => fireEvent.click(screen.getByRole("button", { name: "Papierkorb" }));

    it("marks the trash row of a world whose removal was interrupted, and only that one", () => {
      renderGate([], {
        trash: [trashed("a", { purgeStarted: true }), trashed("b")],
        onLoadTrash: vi.fn().mockResolvedValue(undefined),
        onRestore: vi.fn().mockResolvedValue(undefined),
        onPurge: vi.fn().mockResolvedValue(undefined),
      });
      openTrash();

      const [first, second] = within(
        screen.getByRole("dialog", { name: "Papierkorb" }),
      ).getAllByRole("listitem");
      expect(within(first).getByText("Löschen wurde abgebrochen")).toBeInTheDocument();
      expect(within(second).queryByText("Löschen wurde abgebrochen")).not.toBeInTheDocument();
      // Both ways stay open.
      expect(within(first).getByRole("button", { name: "Wiederherstellen" })).toBeEnabled();
      expect(within(first).getByRole("button", { name: "Endgültig löschen" })).toBeEnabled();
    });

    it("says that the removal had begun in the answer that took it back, once", async () => {
      const onRestore = vi.fn().mockResolvedValue({ purgeInterrupted: true });
      renderGate([], {
        trash: [trashed("a", { purgeStarted: true })],
        onLoadTrash: vi.fn().mockResolvedValue(undefined),
        onRestore,
        onPurge: vi.fn().mockResolvedValue(undefined),
      });
      openTrash();
      expect(screen.queryByText(/Das endgültige Löschen war schon begonnen/)).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Wiederherstellen" }));

      expect(await screen.findByRole("status")).toHaveTextContent(
        "Die Welt ist wieder da. Das endgültige Löschen war schon begonnen: Der Text ist vollständig, ältere Versionen und Sicherungen können fehlen.",
      );
    });

    it("says nothing special when the world was only in the trash", async () => {
      const onRestore = vi.fn().mockResolvedValue({ purgeInterrupted: false });
      renderGate([], {
        trash: [trashed("a")],
        onLoadTrash: vi.fn().mockResolvedValue(undefined),
        onRestore,
        onPurge: vi.fn().mockResolvedValue(undefined),
      });
      openTrash();
      fireEvent.click(screen.getByRole("button", { name: "Wiederherstellen" }));
      await waitFor(() => expect(onRestore).toHaveBeenCalledWith("a"));
      expect(screen.queryByText(/Das endgültige Löschen war schon begonnen/)).toBeNull();
    });

    it("says nothing when the restore failed", async () => {
      const onRestore = vi.fn().mockRejectedValue(new Error("kaputt"));
      renderGate([], {
        trash: [trashed("a", { purgeStarted: true })],
        onLoadTrash: vi.fn().mockResolvedValue(undefined),
        onRestore,
        onPurge: vi.fn().mockResolvedValue(undefined),
      });
      openTrash();
      fireEvent.click(screen.getByRole("button", { name: "Wiederherstellen" }));
      await waitFor(() => expect(onRestore).toHaveBeenCalled());
      expect(screen.queryByText(/Das endgültige Löschen war schon begonnen/)).toBeNull();
    });
  });
  it("shows loading, empty, and error trash states", () => {
    const callbacks = {
      onLoadTrash: vi.fn().mockResolvedValue(undefined),
      onRestore: vi.fn().mockResolvedValue(undefined),
      onPurge: vi.fn().mockResolvedValue(undefined),
    };
    const { rerender } = render(
      <I18nProvider>
        <WorldGate
          worlds={[]}
          theme="system"
          onTheme={vi.fn()}
          onOpen={vi.fn()}
          onCreate={vi.fn()}
          onDelete={vi.fn()}
          trash={null}
          {...callbacks}
        />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Papierkorb" }));
    expect(screen.getByRole("status")).toHaveTextContent("Papierkorb wird geladen");

    rerender(
      <I18nProvider>
        <WorldGate
          worlds={[]}
          theme="system"
          onTheme={vi.fn()}
          onOpen={vi.fn()}
          onCreate={vi.fn()}
          onDelete={vi.fn()}
          trash={[]}
          trashError="Nicht erreichbar"
          {...callbacks}
        />
      </I18nProvider>,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Nicht erreichbar");
    fireEvent.click(screen.getByRole("button", { name: "Erneut laden" }));
    expect(callbacks.onLoadTrash).toHaveBeenCalledTimes(2);
  });

  it("keeps large catalogs bounded and searchable", () => {
    const worlds = Array.from({ length: 52 }, (_, index) =>
      world(String(index + 1), `Chronik ${index + 1}`),
    );
    renderGate(worlds);

    const list = screen.getByRole("list");
    expect(list).toHaveAttribute("data-long", "true");
    expect(screen.getAllByText(/^Chronik \d+$/)).toHaveLength(52);

    fireEvent.change(screen.getByRole("searchbox", { name: "Suche" }), {
      target: { value: "Chronik 42" },
    });

    expect(screen.getByText("Chronik 42")).toBeInTheDocument();
    expect(screen.queryByText("Chronik 41")).not.toBeInTheDocument();
  });

  it("composes the page and catalog through the public scroll-area contract", () => {
    const worlds = Array.from({ length: 12 }, (_, index) => world(String(index + 1)));
    renderGate(worlds);

    const gate = screen.getByRole("main");
    const list = screen.getByRole("list");
    expect(gate).toHaveClass("scroll-area", "world-gate");
    expect(gate).toHaveAttribute("data-axis", "y");
    expect(gate).toHaveAttribute("data-scrollbar", "thin");
    expect(gate).toHaveAttribute("data-surface", "canvas");
    expect(list).toHaveClass("scroll-area", "world-list");
    expect(list).toHaveAttribute("data-axis", "y");
    expect(list).toHaveAttribute("data-scrollbar", "thin");
    expect(list).toHaveAttribute("data-surface", "panel");
    expect(list.closest(".world-list-panel")).toHaveAttribute("data-long", "true");
  });

  it("offers the example world in the help menu, in the interface language", async () => {
    const onOpenExample = vi.fn().mockResolvedValue(undefined);
    renderGate([world("paper")], { onOpenExample });

    fireEvent.click(screen.getByRole("button", { name: "Hilfe" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Beispielwelt öffnen" }));

    await waitFor(() => expect(onOpenExample).toHaveBeenCalledWith("de"));
  });

  it("offers the example world as a button only while there is no world yet", async () => {
    const onOpenExample = vi.fn().mockResolvedValue(undefined);
    renderGate([], { onOpenExample });

    fireEvent.click(screen.getByRole("button", { name: "Beispielwelt öffnen" }));
    await waitFor(() => expect(onOpenExample).toHaveBeenCalledWith("de"));
    expect(screen.getByText(/wird erst zu deiner/)).toBeInTheDocument();

    cleanup();
    renderGate([world("paper")], { onOpenExample });
    expect(screen.queryByRole("button", { name: "Beispielwelt öffnen" })).toBeNull();
  });

  it("marks a world from the example world in its text and label, not only its edge", () => {
    renderGate([
      world("own", "Nordhafen"),
      { ...world("atlas", "Der gläserne Atlas"), origin: "example" },
    ]);

    const example = screen.getByRole("button", {
      name: "Der gläserne Atlas – Beispielwelt – Welt öffnen",
    });
    expect(example.closest(".selection-card")).toHaveClass("selection-card--dashed");
    expect(within(example).getByText(/^Beispielwelt · /)).toBeInTheDocument();
    const own = screen.getByRole("button", { name: "Nordhafen – Welt öffnen" });
    expect(own.closest(".selection-card")).not.toHaveClass("selection-card--dashed");
  });
});

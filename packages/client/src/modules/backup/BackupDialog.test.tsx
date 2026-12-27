import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, uiLocaleStorageKey } from "../../i18n";
import {
  ApplicationGatewayError,
  NetworkFailure,
  type OutcomeTracking,
  quiltorClient,
  RestoreKeys,
} from "../../platform";
import { BackupDialog } from "./BackupDialog";
import type { BackupPreviewDocuments } from "./model";

const backups = [
  { name: "snapshot-1", created: "2026-08-23T08:30:00Z", size: 2048 },
  { name: "snapshot-2", created: "2026-08-24T09:00:00Z", size: 4096 },
];

const previewDocuments = (title: string): BackupPreviewDocuments => ({
  manuscript: {
    chapters: [
      { id: "c1", title, body: "Der echte Text aus der Sicherung.", note: "" },
      { id: "c2", title: "Alternative", body: "Nicht im Buch.", note: "", inBook: false },
    ],
    trash: [
      {
        chapter: { id: "deleted", title: "Gelöscht", body: "", note: "" },
        deletedAt: "2026-08-20T08:00:00.000Z",
        originalFolderPath: [],
        treeItem: { id: "tree-deleted", kind: "chapter", chapterId: "deleted", position: 0 },
      },
    ],
  },
  figures: { nodes: [{ id: "mara", x: 0, y: 0, name: "Mara" }], edges: [] },
  storyboards: { boards: [{ id: "board", title: "Akt Eins" }], nodes: [], edges: [] },
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.spyOn(quiltorClient.application.backup, "location").mockResolvedValue({
    ok: true,
    storage: {
      databasePath: "C:\\Quiltor\\world.sqlite3",
      backupDirectory: "C:\\Quiltor\\backups",
      lastSuccessfulBackup: "2026-08-24T09:00:00Z",
      scope: "application-host",
      canOpenFolder: false,
    },
  });
  vi.spyOn(quiltorClient.platform.clipboard, "writeText").mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  localStorage.removeItem(uiLocaleStorageKey);
  vi.restoreAllMocks();
});

const outcomeStub: OutcomeTracking = {
  notice: null,
  announcement: null,
  unclear: null,
  syncStatus: null,
  loads: 0,
  failed: () => false,
  synced: () => undefined,
};

function renderDialog({
  flush = vi.fn().mockResolvedValue(undefined),
  onBusyChange = vi.fn(),
}: {
  flush?: () => Promise<void>;
  onBusyChange?: (busy: boolean) => void;
} = {}) {
  return {
    flush,
    onBusyChange,
    ...render(
      <I18nProvider>
        <BackupDialog
          onDocumentsReplaced={vi.fn()}
          flush={flush}
          onBusyChange={onBusyChange}
          restoreKeys={new RestoreKeys()}
        />
      </I18nProvider>,
    ),
  };
}

// What the HTTP gateway makes of the server's 409 to a restore; request.test.ts holds that
// mapping, here it is what the view must show (T-472).
function restoreConflict(code: string, text: string) {
  return new ApplicationGatewayError(text, code, { category: "conflict" });
}

const RESTORE_CONFLICTS = [
  [
    "backup.conflicting_request",
    "Diese Anfrage gehört zu einer anderen Wiederherstellung. Dein aktueller Stand ist unverändert. Lade die Seite neu und versuche es erneut.",
  ],
  [
    "backup.restore_target_changed",
    "Die Welt wurde in der Zwischenzeit geändert, zum Beispiel in einem anderen Fenster. Dein aktueller Stand ist unverändert. Lade die Seite neu und versuche es erneut.",
  ],
] as const;

describe("BackupDialog", () => {
  it("reads its list again after a load: the backup made before it is the way back (F-447-10)", async () => {
    const list = vi
      .spyOn(quiltorClient.application.backup, "list")
      .mockResolvedValue({ ok: true, backups: [backups[0]] });
    const flush = async () => undefined;
    const shown = (loads: number) => (
      <I18nProvider>
        <BackupDialog
          onDocumentsReplaced={vi.fn()}
          flush={flush}
          outcome={{ ...outcomeStub, loads }}
          restoreKeys={new RestoreKeys()}
        />
      </I18nProvider>
    );
    const { rerender } = render(shown(1));
    const items = () =>
      within(screen.getByRole("navigation", { name: "Sicherungen" })).findAllByRole("button");
    expect(await items()).toHaveLength(1);
    expect(list).toHaveBeenCalledOnce();
    list.mockResolvedValue({
      ok: true,
      backups: [{ ...backups[0], name: "before-the-restore" }, backups[0]],
    });
    rerender(shown(2));
    await waitFor(async () => expect(await items()).toHaveLength(2));
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("shows a failed initial flush without reading backup state", async () => {
    const list = vi.spyOn(quiltorClient.application.backup, "list");
    renderDialog({ flush: vi.fn().mockRejectedValue(new Error("Draft could not be saved")) });
    expect(await screen.findByRole("alert")).toHaveTextContent("Draft could not be saved");
    expect(list).not.toHaveBeenCalled();
    expect(quiltorClient.application.backup.location).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: "Sicherung wiederherstellen" }),
    ).not.toBeInTheDocument();
  });

  it("shows host storage paths, copies the path, and offers no fake folder action", async () => {
    vi.spyOn(quiltorClient.application.backup, "list").mockResolvedValue({ ok: true, backups: [] });
    renderDialog();

    fireEvent.click(await screen.findByText("Speicherort der Sicherungen"));
    expect(await screen.findByText("C:\\Quiltor\\world.sqlite3")).toBeVisible();
    expect(screen.getByText("C:\\Quiltor\\backups")).toBeVisible();
    expect(screen.getByText(/bei Webhosting auf dem Server/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Pfad kopieren" }));
    await waitFor(() =>
      expect(quiltorClient.platform.clipboard.writeText).toHaveBeenCalledWith(
        "C:\\Quiltor\\backups",
      ),
    );
    expect(screen.queryByRole("button", { name: /Ordner.*öffnen/i })).not.toBeInTheDocument();
  });

  it("says in the app's language that the path could not be copied (T-685)", async () => {
    vi.spyOn(quiltorClient.application.backup, "list").mockResolvedValue({ ok: true, backups: [] });
    vi.mocked(quiltorClient.platform.clipboard.writeText).mockRejectedValue(
      new Error("Clipboard access is unavailable in this host."),
    );
    renderDialog();

    fireEvent.click(await screen.findByText("Speicherort der Sicherungen"));
    fireEvent.click(await screen.findByRole("button", { name: "Pfad kopieren" }));

    expect(
      await screen.findByText(
        "Kopieren war nicht möglich. Markiere den Text und kopiere ihn von Hand.",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/Clipboard access/)).not.toBeInTheDocument();
  });

  it("shows no paths and offers none to copy where a hosted server names none (T-693)", async () => {
    vi.spyOn(quiltorClient.application.backup, "list").mockResolvedValue({ ok: true, backups: [] });
    vi.spyOn(quiltorClient.application.backup, "location").mockResolvedValue({
      ok: true,
      storage: {
        databasePath: "",
        backupDirectory: "",
        lastSuccessfulBackup: null,
        scope: "application-host",
        canOpenFolder: false,
      },
    });
    renderDialog();

    fireEvent.click(await screen.findByText("Speicherort der Sicherungen"));
    expect(screen.getByText("Letzte erfolgreiche Sicherung")).toBeVisible();
    expect(screen.queryByText("Datenbankdatei")).not.toBeInTheDocument();
    expect(screen.queryByText("Sicherungsordner")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pfad kopieren" })).not.toBeInTheDocument();
  });

  it("keeps the storage location closed until asked for", async () => {
    vi.spyOn(quiltorClient.application.backup, "list").mockResolvedValue({ ok: true, backups: [] });
    renderDialog();

    await screen.findByText("Speicherort der Sicherungen");
    expect(screen.getByText("C:\\Quiltor\\backups")).not.toBeVisible();
  });

  it("explains the automatic backups with the interval and count the server reports", async () => {
    vi.spyOn(quiltorClient.application.backup, "list").mockResolvedValue({ ok: true, backups: [] });
    vi.spyOn(quiltorClient.application.backup, "location").mockResolvedValue({
      ok: true,
      storage: {
        databasePath: "C:\\Quiltor\\world.sqlite3",
        backupDirectory: "C:\\Quiltor\\backups",
        lastSuccessfulBackup: null,
        scope: "application-host",
        canOpenFolder: false,
        intervalSeconds: 300,
        keep: 40,
      },
    });
    renderDialog();

    expect(
      await screen.findByText(
        "Quiltor sichert dein Projekt beim Speichern automatisch, höchstens alle 5 Minuten. Die letzten 40 Sicherungen bleiben erhalten.",
      ),
    ).toBeVisible();
  });

  it("leaves the count sentence out when the server sends no interval or count", async () => {
    vi.spyOn(quiltorClient.application.backup, "list").mockResolvedValue({ ok: true, backups: [] });
    renderDialog();

    await screen.findByText("Speicherort der Sicherungen");
    expect(screen.queryByText(/Quiltor sichert dein Projekt/)).not.toBeInTheDocument();
  });

  it("flushes before preview and enables restore only after validated content loads", async () => {
    const order: string[] = [];
    const flush = vi.fn(async () => void order.push("flush"));
    vi.spyOn(quiltorClient.application.backup, "list").mockImplementation(async () => {
      order.push("list");
      return { ok: true, backups: [backups[0]] };
    });
    vi.spyOn(quiltorClient.application.backup, "preview").mockImplementation(async () => {
      order.push("preview");
      return { ok: true, documents: previewDocuments("Gesicherter Prolog") };
    });
    const restore = vi.spyOn(quiltorClient.application.backup, "restore");
    renderDialog({ flush });

    const backup = await within(screen.getByRole("navigation", { name: "Sicherungen" })).findByRole(
      "button",
      { name: /2 KB/ },
    );
    expect(order).toEqual(["flush", "list"]);
    fireEvent.click(backup);
    expect(
      screen.queryByRole("button", { name: "Sicherung wiederherstellen" }),
    ).not.toBeInTheDocument();
    expect(await screen.findByText("Gesicherter Prolog")).toBeVisible();
    expect(screen.getByText("Der echte Text aus der Sicherung.")).toBeVisible();
    expect(screen.getByText("1 zurückgestellt")).toBeVisible();
    expect(screen.getByText("1 im Papierkorb")).toBeVisible();
    expect(screen.getByText("1 Figuren und Orte")).toBeVisible();
    expect(screen.getByText("1 Storyboards")).toBeVisible();
    expect(order).toEqual(["flush", "list", "flush", "preview"]);

    fireEvent.click(screen.getByRole("button", { name: "Sicherung wiederherstellen" }));
    expect(screen.getByRole("alertdialog", { name: "Sicherung wiederherstellen" })).toBeVisible();
    expect(restore).not.toHaveBeenCalled();
  });

  it.each(["de", "en"])("writes its three dates the way the %s interface does", async (locale) => {
    localStorage.setItem(uiLocaleStorageKey, locale);
    vi.spyOn(quiltorClient.application.backup, "list").mockResolvedValue({
      ok: true,
      backups: [backups[0]],
    });
    vi.spyOn(quiltorClient.application.backup, "preview").mockResolvedValue({
      ok: true,
      documents: previewDocuments("Gesicherter Prolog"),
    });
    renderDialog();

    // English puts a narrow no-break space before AM/PM; the matchers read it as a plain one.
    const plainSpaces = (text: string) => text.replace(/\s+/g, " ");
    const shown = (moment: string) => plainSpaces(new Date(moment).toLocaleString(locale));
    const created = shown(backups[0].created);
    const backup = await screen.findByRole("button", { name: /2 KB/ });
    expect(backup).toHaveTextContent(created);
    fireEvent.click(backup);
    expect(
      await screen.findByRole("heading", { name: (name) => plainSpaces(name) === created }),
    ).toBeVisible();
    expect(screen.getByText(shown("2026-08-24T09:00:00Z"))).toBeInTheDocument();
  });

  it("keeps restore unavailable after preview or flush failure", async () => {
    vi.spyOn(quiltorClient.application.backup, "list").mockResolvedValue({
      ok: true,
      backups: [backups[0]],
    });
    const preview = vi
      .spyOn(quiltorClient.application.backup, "preview")
      .mockRejectedValue(new Error("Die Sicherung ist beschädigt"));
    const flush = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
    const view = renderDialog({ flush });
    const backup = await screen.findByRole("button", { name: /2 KB/ });
    fireEvent.click(backup);
    expect(await screen.findByRole("alert")).toHaveTextContent("Die Sicherung ist beschädigt");
    expect(
      screen.queryByRole("button", { name: "Sicherung wiederherstellen" }),
    ).not.toBeInTheDocument();

    view.unmount();
    vi.restoreAllMocks();
    vi.spyOn(quiltorClient.application.backup, "location").mockResolvedValue({
      ok: true,
      storage: {
        databasePath: "db",
        backupDirectory: "backups",
        lastSuccessfulBackup: null,
        scope: "application-host",
        canOpenFolder: false,
      },
    });
    vi.spyOn(quiltorClient.application.backup, "list").mockResolvedValue({
      ok: true,
      backups: [backups[0]],
    });
    const rejectingFlush = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Entwurf bleibt ungespeichert"));
    renderDialog({ flush: rejectingFlush });
    fireEvent.click(await screen.findByRole("button", { name: /2 KB/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Entwurf bleibt ungespeichert");
    expect(preview).toHaveBeenCalledOnce();
    expect(
      screen.queryByRole("button", { name: "Sicherung wiederherstellen" }),
    ).not.toBeInTheDocument();
  });

  it("ignores a late preview response after another backup is selected", async () => {
    vi.spyOn(quiltorClient.application.backup, "list").mockResolvedValue({ ok: true, backups });
    const first = deferred<{ ok: true; documents: BackupPreviewDocuments }>();
    const second = deferred<{ ok: true; documents: BackupPreviewDocuments }>();
    vi.spyOn(quiltorClient.application.backup, "preview").mockImplementation((name) =>
      name === "snapshot-1" ? first.promise : second.promise,
    );
    renderDialog();
    const list = screen.getByRole("navigation", { name: "Sicherungen" });
    const buttons = await within(list).findAllByRole("button");
    fireEvent.click(buttons[0]);
    fireEvent.click(buttons[1]);
    second.resolve({ ok: true, documents: previewDocuments("Neuer Stand") });
    expect(await screen.findByText("Neuer Stand")).toBeVisible();
    first.resolve({ ok: true, documents: previewDocuments("Alter Stand") });
    await waitFor(() => expect(screen.queryByText("Alter Stand")).not.toBeInTheDocument());
    expect(screen.getByText("Neuer Stand")).toBeVisible();
  });

  it("flushes before restore and reports a committed restore mirror warning", async () => {
    vi.spyOn(quiltorClient.application.backup, "list").mockResolvedValue({
      ok: true,
      backups: [backups[0]],
    });
    vi.spyOn(quiltorClient.application.backup, "preview").mockResolvedValue({
      ok: true,
      documents: previewDocuments("Warnung"),
    });
    const restore = vi.spyOn(quiltorClient.application.backup, "restore").mockResolvedValue({
      ok: true,
      warnings: ["backup.mirror_failed"],
    });
    const flush = vi.fn().mockResolvedValue(undefined);
    const { onBusyChange } = renderDialog({ flush });
    fireEvent.click(await screen.findByRole("button", { name: /2 KB/ }));
    await screen.findByText("Warnung");
    fireEvent.click(screen.getByRole("button", { name: "Sicherung wiederherstellen" }));
    const dialog = screen.getByRole("alertdialog", { name: "Sicherung wiederherstellen" });

    vi.useFakeTimers();
    try {
      const confirm = within(dialog).getByRole("button", { name: /gedrückt halten/i });
      fireEvent.pointerDown(confirm, {
        pointerId: 1,
      });
      fireEvent.pointerDown(confirm, { pointerId: 2 });
      await vi.advanceTimersByTimeAsync(3000);
    } finally {
      vi.useRealTimers();
    }

    expect(
      await screen.findByText(/Spiegeldateien konnten nicht aktualisiert werden/),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Quiltor neu laden" })).toBeVisible();
    expect(flush).toHaveBeenCalledTimes(3);
    expect(restore).toHaveBeenCalledOnce();
    expect(onBusyChange).toHaveBeenLastCalledWith(true);
  });

  it.each(RESTORE_CONFLICTS)(
    "shows its own advice when a restore is refused with %s",
    async (code, text) => {
      vi.spyOn(quiltorClient.application.backup, "list").mockResolvedValue({
        ok: true,
        backups: [backups[0]],
      });
      vi.spyOn(quiltorClient.application.backup, "preview").mockResolvedValue({
        ok: true,
        documents: previewDocuments("Konflikt"),
      });
      vi.spyOn(quiltorClient.application.backup, "restore").mockRejectedValue(
        restoreConflict(code, text),
      );
      renderDialog();
      fireEvent.click(await screen.findByRole("button", { name: /2 KB/ }));
      await screen.findByText("Konflikt");
      fireEvent.click(screen.getByRole("button", { name: "Sicherung wiederherstellen" }));
      const dialog = screen.getByRole("alertdialog", { name: "Sicherung wiederherstellen" });
      vi.useFakeTimers();
      try {
        const confirm = within(dialog).getByRole("button", { name: /gedrückt halten/i });
        fireEvent.pointerDown(confirm, { pointerId: 1 });
        await vi.advanceTimersByTimeAsync(3000);
      } finally {
        vi.useRealTimers();
      }
      expect(await screen.findByRole("alert")).toHaveTextContent(text);
      expect(screen.queryByText(/Bewahre deinen Entwurf auf/)).toBeNull();
    },
  );

  it.each([
    ["hands an unclear outcome on and shows its message", true],
    ["keeps the error of a known outcome", false],
  ])("%s", async (_, unclear) => {
    vi.spyOn(quiltorClient.application.backup, "list").mockResolvedValue({
      ok: true,
      backups: [backups[0]],
    });
    vi.spyOn(quiltorClient.application.backup, "preview").mockResolvedValue({
      ok: true,
      documents: previewDocuments("Ausgang"),
    });
    const lost = new NetworkFailure("Verbindung weg", new TypeError("Failed to fetch"));
    vi.spyOn(quiltorClient.application.backup, "restore").mockRejectedValue(lost);
    const failed = vi.fn(() => unclear);
    const onDocumentsReplaced = vi.fn();
    render(
      <I18nProvider>
        <BackupDialog
          onDocumentsReplaced={onDocumentsReplaced}
          flush={vi.fn().mockResolvedValue(undefined)}
          outcome={{ ...outcomeStub, failed, notice: unclear && <p>Ausgang unklar</p> }}
          restoreKeys={new RestoreKeys()}
        />
      </I18nProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: /2 KB/ }));
    await screen.findByText("Ausgang");
    fireEvent.click(screen.getByRole("button", { name: "Sicherung wiederherstellen" }));
    const dialog = screen.getByRole("alertdialog", { name: "Sicherung wiederherstellen" });
    vi.useFakeTimers();
    try {
      fireEvent.pointerDown(within(dialog).getByRole("button", { name: /gedrückt halten/i }), {
        pointerId: 1,
      });
      await vi.advanceTimersByTimeAsync(3000);
    } finally {
      vi.useRealTimers();
    }
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(failed).toHaveBeenCalledWith({ kind: "restore", target: "backup:snapshot-1" }, lost);
    expect(onDocumentsReplaced).not.toHaveBeenCalled();
    if (unclear) expect(screen.queryByText("Verbindung weg")).toBeNull();
    else expect(screen.getByText("Verbindung weg")).toBeVisible();
    if (unclear) expect(screen.getByText("Ausgang unklar")).toBeVisible();
  });

  it("sends the key of a click whose outcome is unknown again, and a new one for a known", async () => {
    vi.spyOn(quiltorClient.application.backup, "list").mockResolvedValue({
      ok: true,
      backups: [backups[0]],
    });
    vi.spyOn(quiltorClient.application.backup, "preview").mockResolvedValue({
      ok: true,
      documents: previewDocuments("Schluessel"),
    });
    const restore = vi
      .spyOn(quiltorClient.application.backup, "restore")
      .mockRejectedValueOnce(new NetworkFailure("weg", new TypeError("Failed to fetch")))
      .mockRejectedValue(new Error("bekannt"));
    renderDialog({ flush: vi.fn().mockResolvedValue(undefined) });
    fireEvent.click(await screen.findByRole("button", { name: /2 KB/ }));
    await screen.findByText("Schluessel");
    for (let click = 1; click <= 3; click++) {
      fireEvent.click(screen.getByRole("button", { name: "Sicherung wiederherstellen" }));
      const dialog = screen.getByRole("alertdialog", { name: "Sicherung wiederherstellen" });
      vi.useFakeTimers();
      try {
        const confirm = within(dialog).getByRole("button", { name: /gedrückt halten/i });
        fireEvent.pointerDown(confirm, { pointerId: 1 });
        await vi.advanceTimersByTimeAsync(3000);
      } finally {
        vi.useRealTimers();
      }
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(restore).toHaveBeenCalledTimes(click);
    }
    const [first, second, third] = restore.mock.calls.map(([, key]) => key);
    expect(second).toBe(first);
    expect(third).not.toBe(first);
  });

  it("sends a restore through the keys of the dialog that hosts it, not through its own (F-446-7)", async () => {
    vi.spyOn(quiltorClient.application.backup, "list").mockResolvedValue({
      ok: true,
      backups: [backups[0]],
    });
    vi.spyOn(quiltorClient.application.backup, "preview").mockResolvedValue({
      ok: true,
      documents: previewDocuments("Gastgeber"),
    });
    vi.spyOn(quiltorClient.application.backup, "restore").mockRejectedValue(new Error("bekannt"));
    const hostKeys = new RestoreKeys();
    const attempt = vi.spyOn(hostKeys, "attempt");
    render(
      <I18nProvider>
        <BackupDialog
          onDocumentsReplaced={vi.fn()}
          flush={vi.fn().mockResolvedValue(undefined)}
          restoreKeys={hostKeys}
        />
      </I18nProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: /2 KB/ }));
    await screen.findByText("Gastgeber");
    fireEvent.click(screen.getByRole("button", { name: "Sicherung wiederherstellen" }));
    const dialog = screen.getByRole("alertdialog", { name: "Sicherung wiederherstellen" });
    vi.useFakeTimers();
    try {
      fireEvent.pointerDown(within(dialog).getByRole("button", { name: /gedrückt halten/i }), {
        pointerId: 1,
      });
      await vi.advanceTimersByTimeAsync(3000);
    } finally {
      vi.useRealTimers();
    }
    await waitFor(() =>
      expect(attempt).toHaveBeenCalledWith("backup:snapshot-1", expect.any(Function)),
    );
  });

  it("holds the host while a restore runs and lets it go when the restore fails", async () => {
    vi.spyOn(quiltorClient.application.backup, "list").mockResolvedValue({
      ok: true,
      backups: [backups[0]],
    });
    vi.spyOn(quiltorClient.application.backup, "preview").mockResolvedValue({
      ok: true,
      documents: previewDocuments("Laufend"),
    });
    const pending = deferred<{ ok: true }>();
    const restore = vi
      .spyOn(quiltorClient.application.backup, "restore")
      .mockReturnValue(pending.promise);
    const { onBusyChange } = renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: /2 KB/ }));
    await screen.findByText("Laufend");
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByRole("button", { name: "Sicherung wiederherstellen" }));
    const dialog = screen.getByRole("alertdialog", { name: "Sicherung wiederherstellen" });
    vi.useFakeTimers();
    try {
      const confirm = within(dialog).getByRole("button", { name: /gedrückt halten/i });
      fireEvent.pointerDown(confirm, { pointerId: 1 });
      await vi.advanceTimersByTimeAsync(3000);
    } finally {
      vi.useRealTimers();
    }
    await waitFor(() => expect(restore).toHaveBeenCalledOnce());
    expect(onBusyChange).toHaveBeenLastCalledWith(true);

    pending.reject(new Error("offline"));
    expect(await screen.findByRole("alert")).toHaveTextContent("offline");
    await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(false));
  });

  it("reports list failures", async () => {
    vi.spyOn(quiltorClient.application.backup, "list").mockRejectedValue(new Error("offline"));
    const { onBusyChange } = renderDialog();
    expect(await screen.findByRole("alert")).toHaveTextContent("offline");
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
  });
});

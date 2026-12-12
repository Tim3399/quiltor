import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import {
  ApplicationGatewayError,
  NetworkFailure,
  quiltorClient,
  RestoreKeys,
} from "../../platform";
import type { Manuscript } from "../manuscript";
import type { SnapshotInfo } from "./model";
import { startingVersionsTab, VersionsDialog } from "./VersionsDialog";

// The backup and sync bodies are tested with their own dialogs; here they are stand-ins that
// show what the shell handed them. The versions tab is the real one, over a mocked gateway.
const hosted = vi.hoisted(() => ({
  backups: {
    onBusyChange: undefined as ((busy: boolean) => void) | undefined,
    restoreKeys: [] as unknown[],
  },
  sync: { onBusyChange: undefined as ((busy: boolean) => void) | undefined },
}));

vi.mock("../backup/BackupDialog", () => ({
  BackupDialog: (props: {
    embedded?: boolean;
    onBusyChange?: (busy: boolean) => void;
    restoreKeys?: unknown;
  }) => {
    hosted.backups.onBusyChange = props.onBusyChange;
    hosted.backups.restoreKeys.push(props.restoreKeys);
    return <div data-testid="backups" data-embedded={String(props.embedded)} />;
  },
}));
vi.mock("../cloud/CloudDialog", () => ({
  CloudDialog: (props: { embedded?: boolean; onBusyChange?: (busy: boolean) => void }) => {
    hosted.sync.onBusyChange = props.onBusyChange;
    return <div data-testid="sync" data-embedded={String(props.embedded)} />;
  },
}));

const manual: SnapshotInfo = {
  hash: "commit-manual",
  shortHash: "abc1234",
  date: "2026-10-28T12:20:00",
  subject: "Vor dem Umbau",
  kind: "manual",
};
const beforeRestore: SnapshotInfo = {
  hash: "commit-before",
  shortHash: "def5678",
  date: "2026-10-29T09:05:00",
  subject: "Before restore",
  kind: "before-restore",
};

const history = quiltorClient.application.history;

let commits: SnapshotInfo[];
let calls: string[];
let restore: ReturnType<typeof vi.fn<(id: string, requestKey: string) => Promise<void>>>;

beforeEach(() => {
  commits = [manual];
  calls = [];
  vi.spyOn(history, "log").mockImplementation(async () => ({ ok: true, commits }));
  vi.spyOn(history, "diff").mockResolvedValue({ ok: true, diff: "", newFiles: [], mode: "word" });
  vi.spyOn(quiltorClient.application.backup, "status").mockResolvedValue({
    suggestedMessage: 'Chapter "Anfang" edited',
  } as Awaited<ReturnType<typeof quiltorClient.application.backup.status>>);
  restore = vi.fn(async (id: string) => {
    calls.push(`restore:${id}`);
  });
  vi.spyOn(history, "restore").mockImplementation(restore);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const manuscript = { chapters: [], trash: [] } as unknown as Manuscript;

function renderDialog(
  props: Partial<React.ComponentProps<typeof VersionsDialog>> = {},
  onClose = vi.fn(),
) {
  const onDocumentsReplaced = vi.fn(() => calls.push("replaced"));
  const flush = vi.fn(async () => {
    calls.push("flush");
  });
  render(
    <I18nProvider>
      <VersionsDialog
        onClose={onClose}
        flush={flush}
        manuscript={manuscript}
        onDocumentsReplaced={onDocumentsReplaced}
        {...props}
      />
    </I18nProvider>,
  );
  return { onClose, onDocumentsReplaced, flush };
}

const tab = (name: string) => screen.getByRole("tab", { name });
const states = () => screen.getByRole("navigation", { name: "Stände" });
// After an inner dialog closes, the sheet leaves `inert` in that dialog's effect clean-up, a beat
// after the dialog left the DOM. Anything read right after it waits for the list to be reachable.
const findStates = () => screen.findByRole("navigation", { name: "Stände" });
const noteField = () => screen.getByRole("textbox", { name: "Was hat sich geändert?" });
const saveButton = () => screen.getByRole("button", { name: "Version festhalten" });

async function chooseManualVersion() {
  fireEvent.click(await within(states()).findByRole("button", { name: /Vor dem Umbau/ }));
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

describe("VersionsDialog", () => {
  it("names itself and offers the three tabs, starting on versions", async () => {
    renderDialog();
    expect(screen.getByRole("dialog", { name: "Versionen & Sicherungen" })).toBeInTheDocument();
    expect(screen.getAllByRole("tab").map((item) => item.textContent)).toEqual([
      "Versionen",
      "Automatische Sicherungen",
      "Mit anderen Geräten abgleichen",
    ]);
    expect(tab("Versionen")).toHaveAttribute("aria-selected", "true");
    expect(await within(states()).findByRole("button", { name: /Vor dem Umbau/ })).toBeVisible();
    expect(screen.queryByTestId("backups")).toBeNull();
    expect(screen.queryByTestId("sync")).toBeNull();
  });

  it.each([
    ["backups", "Automatische Sicherungen"],
    ["sync", "Mit anderen Geräten abgleichen"],
  ] as const)("starts on the %s tab it was asked for", (start, name) => {
    renderDialog({ tab: start });
    expect(tab(name)).toHaveAttribute("aria-selected", "true");
    expect(screen.getAllByRole("tab", { selected: true })).toHaveLength(1);
    expect(screen.getByTestId(start)).toHaveAttribute("data-embedded", "true");
  });

  it("shows only the body of the selected tab and switches on activation", () => {
    renderDialog({ tab: "backups" });
    expect(screen.queryByRole("navigation", { name: "Stände" })).toBeNull();
    fireEvent.click(tab("Mit anderen Geräten abgleichen"));
    expect(screen.getByTestId("sync")).toBeInTheDocument();
    expect(screen.queryByTestId("backups")).toBeNull();
  });

  it("puts the cursor into the note field only when asked", async () => {
    renderDialog({ focusNote: true });
    await waitFor(() => expect(noteField()).toHaveFocus());
    cleanup();
    renderDialog();
    expect(noteField()).not.toHaveFocus();
  });

  it("has no sync tab where syncing is not available, and a sync start falls back", () => {
    renderDialog({ tab: "sync", syncAvailable: false });
    expect(screen.queryByRole("tab", { name: "Mit anderen Geräten abgleichen" })).toBeNull();
    expect(tab("Versionen")).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByTestId("sync")).toBeNull();
  });

  it("keeps the sync tab when the installation does not say (an older server)", () => {
    renderDialog({ tab: "sync", syncAvailable: undefined });
    expect(tab("Mit anderen Geräten abgleichen")).toHaveAttribute("aria-selected", "true");
  });

  it("neither switches tabs nor closes while a restore is running", () => {
    const { onClose } = renderDialog({ tab: "backups" });
    act(() => hosted.backups.onBusyChange?.(true));
    expect(tab("Versionen")).toBeDisabled();
    expect(tab("Mit anderen Geräten abgleichen")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Dialog schließen" }));
    expect(onClose).not.toHaveBeenCalled();

    act(() => hosted.backups.onBusyChange?.(false));
    expect(tab("Versionen")).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Dialog schließen" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("holds the sync tab in place while a sync is running", () => {
    renderDialog({ tab: "sync" });
    act(() => hosted.sync.onBusyChange?.(true));
    expect(tab("Automatische Sicherungen")).toBeDisabled();
  });
});

describe("VersionsDialog, holding on to a version", () => {
  it("saves locally only, without an upload choice, and selects the new version", async () => {
    const save = vi
      .spyOn(quiltorClient.application.backup, "saveSnapshot")
      .mockImplementation(async () => {
        calls.push("save");
        commits = [{ ...manual, hash: "commit-new", shortHash: "new0001", subject: "Neu" }, manual];
        return { created: true } as Awaited<
          ReturnType<typeof quiltorClient.application.backup.saveSnapshot>
        >;
      });
    renderDialog();
    await waitFor(() => expect(saveButton()).toBeEnabled());
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /hochladen|anmelden/i })).toBeNull();

    calls = [];
    fireEvent.change(noteField(), { target: { value: "Vor dem Umbau" } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(save).toHaveBeenCalledWith("Vor dem Umbau", false));
    expect(calls.slice(0, 2)).toEqual(["flush", "save"]);
    const created = await within(states()).findByRole("button", { name: /Neu/ });
    await waitFor(() => expect(created).toHaveAttribute("aria-pressed", "true"));
    expect(screen.getByRole("status")).toHaveTextContent("Version festgehalten.");
  });

  it("says so when nothing changed, keeps the note and selects nothing", async () => {
    // The server records no version without changes and says so in its answer.
    const save = vi
      .spyOn(quiltorClient.application.backup, "saveSnapshot")
      .mockResolvedValue({ created: false } as Awaited<
        ReturnType<typeof quiltorClient.application.backup.saveSnapshot>
      >);
    renderDialog();
    await within(states()).findByRole("button", { name: /Vor dem Umbau/ });
    await waitFor(() => expect(saveButton()).toBeEnabled());
    fireEvent.change(noteField(), { target: { value: "Vor dem Umbau" } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(save).toHaveBeenCalledWith("Vor dem Umbau", false));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "Seit der letzten Version hat sich nichts geändert.",
      ),
    );
    expect(screen.getByRole("status")).not.toHaveTextContent("festgehalten");
    expect(noteField()).toHaveValue("Vor dem Umbau");
    expect(within(states()).getAllByRole("button", { pressed: true })).toHaveLength(1);
    expect(within(states()).getByRole("button", { name: /Aktueller Stand/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  // T-167: a second tab holds a version between opening and the click. The head moves, but this
  // request wrote nothing, so the note stays and nothing is announced as held.
  it("trusts the server's answer, not a head another tab moved", async () => {
    const save = vi
      .spyOn(quiltorClient.application.backup, "saveSnapshot")
      .mockImplementation(async () => {
        commits = [
          { ...manual, hash: "commit-other", shortHash: "oth0001", subject: "Anderer Tab" },
          manual,
        ];
        return { created: false } as Awaited<
          ReturnType<typeof quiltorClient.application.backup.saveSnapshot>
        >;
      });
    renderDialog();
    await within(states()).findByRole("button", { name: /Vor dem Umbau/ });
    await waitFor(() => expect(saveButton()).toBeEnabled());
    fireEvent.change(noteField(), { target: { value: "Meine Notiz" } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(save).toHaveBeenCalledWith("Meine Notiz", false));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "Seit der letzten Version hat sich nichts geändert.",
      ),
    );
    expect(noteField()).toHaveValue("Meine Notiz");
  });

  it("keeps the server's suggestion out of the note and sends an empty note so the server names it", async () => {
    const save = vi
      .spyOn(quiltorClient.application.backup, "saveSnapshot")
      .mockResolvedValue(
        {} as Awaited<ReturnType<typeof quiltorClient.application.backup.saveSnapshot>>,
      );
    renderDialog();
    await waitFor(() => expect(saveButton()).toBeEnabled());
    // The author sees no server wording to edit, only a hint what an empty note does.
    expect(noteField()).toHaveValue("");
    expect(noteField()).toHaveAttribute(
      "placeholder",
      "Leer lassen, dann beschreibt Quiltor die Änderung selbst.",
    );
    fireEvent.click(saveButton());
    // An empty note is the flag: the server names the snapshot and records kind "changes" (T-85).
    await waitFor(() => expect(save).toHaveBeenCalledWith("", false));
  });
});

describe("VersionsDialog, restoring a version", () => {
  it("offers no restore for the current state", async () => {
    renderDialog();
    await within(states()).findByRole("button", { name: /Vor dem Umbau/ });
    expect(within(states()).getByRole("button", { name: /Aktueller Stand/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.queryByRole("button", { name: "Diese Version wiederherstellen" })).toBeNull();
    await chooseManualVersion();
    expect(screen.getByRole("button", { name: "Diese Version wiederherstellen" })).toBeVisible();
  });

  it("asks first, then saves, restores and hands the documents over, in that order", async () => {
    const { onDocumentsReplaced, onClose } = renderDialog();
    await chooseManualVersion();
    fireEvent.click(screen.getByRole("button", { name: "Diese Version wiederherstellen" }));
    const confirm = screen.getByRole("alertdialog");
    expect(confirm).toHaveTextContent(
      "Version „28.10.2026, 12:20 · Vor dem Umbau“ wiederherstellen? Dein aktueller Stand wird vorher als Version festgehalten, du kannst also zurück.",
    );
    expect(restore).not.toHaveBeenCalled();

    calls = [];
    commits = [beforeRestore, manual];
    fireEvent.click(within(confirm).getByRole("button", { name: "Wiederherstellen" }));
    await waitFor(() => expect(onDocumentsReplaced).toHaveBeenCalledOnce());
    expect(calls).toEqual(["flush", "restore:commit-manual", "replaced"]);
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Version wiederhergestellt. Dein vorheriger Stand ist als „Vor Wiederherstellung“ festgehalten.",
    );
    // The list is read again and shows the state the server held on to first.
    expect(
      await within(states()).findByRole("button", { name: /Vor Wiederherstellung, 29\.10\.2026/ }),
    ).toBeVisible();
    // The workspace is stale now: the dialog stays until the author reloads.
    fireEvent.click(screen.getByRole("button", { name: "Dialog schließen" }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Quiltor neu laden" })).toBeVisible();
  });

  // T-166: the server keeps the current state as "before restore" first; when the restore then
  // fails, that entry exists and the list has to show it without reopening the dialog.
  it("reads the list again when a restore fails after the server kept the current state", async () => {
    const { onDocumentsReplaced } = renderDialog();
    await chooseManualVersion();
    restore.mockImplementationOnce(async () => {
      commits = [beforeRestore, manual];
      throw new Error("Restore failed");
    });
    fireEvent.click(screen.getByRole("button", { name: "Diese Version wiederherstellen" }));
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "Wiederherstellen" }),
    );
    expect(await screen.findByText("Restore failed")).toBeVisible();
    expect(
      await within(await findStates()).findByRole("button", {
        name: /Vor Wiederherstellung, 29\.10\.2026/,
      }),
    ).toBeVisible();
    expect(onDocumentsReplaced).not.toHaveBeenCalled();
  });

  it("sends nothing to the server when the open work could not be saved", async () => {
    const { onDocumentsReplaced, flush } = renderDialog();
    await chooseManualVersion();
    flush.mockRejectedValueOnce(new Error("Draft could not be saved"));
    fireEvent.click(screen.getByRole("button", { name: "Diese Version wiederherstellen" }));
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "Wiederherstellen" }),
    );
    expect(await screen.findByText("Draft could not be saved")).toBeVisible();
    expect(restore).not.toHaveBeenCalled();
    expect(onDocumentsReplaced).not.toHaveBeenCalled();
  });

  it.each(RESTORE_CONFLICTS)(
    "shows its own advice when a version restore is refused with %s",
    async (code, text) => {
      restore.mockRejectedValueOnce(restoreConflict(code, text));
      renderDialog();
      await chooseManualVersion();
      fireEvent.click(screen.getByRole("button", { name: "Diese Version wiederherstellen" }));
      fireEvent.click(
        within(screen.getByRole("alertdialog")).getByRole("button", { name: "Wiederherstellen" }),
      );
      expect(await screen.findByText(text)).toBeVisible();
      expect(screen.queryByText(/Bewahre deinen Entwurf auf/)).toBeNull();
    },
  );

  it("restores once, however often the confirmation is pressed", async () => {
    let finish!: () => void;
    restore.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const { onClose } = renderDialog();
    await chooseManualVersion();
    fireEvent.click(screen.getByRole("button", { name: "Diese Version wiederherstellen" }));
    const confirmButton = within(screen.getByRole("alertdialog")).getByRole("button", {
      name: "Wiederherstellen",
    });
    fireEvent.click(confirmButton);
    fireEvent.click(confirmButton);
    await waitFor(() => expect(restore).toHaveBeenCalledOnce());
    // While it runs, the dialog can be neither left nor switched away from. The confirmation
    // stays on top, so the sheet behind it is read as hidden.
    expect(
      screen.getByRole("tab", { name: "Automatische Sicherungen", hidden: true }),
    ).toBeDisabled();
    const sheetClose = screen
      .getAllByRole("button", { name: "Dialog schließen", hidden: true })
      .find((button) => !screen.getByRole("alertdialog").contains(button));
    fireEvent.click(sheetClose as HTMLElement);
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => finish());
    expect(restore).toHaveBeenCalledOnce();
  });
});

describe("startingVersionsTab", () => {
  it("falls back to versions for a sync request without a sync tab", () => {
    expect(startingVersionsTab("sync", false)).toBe("versions");
    expect(startingVersionsTab("sync", true)).toBe("sync");
    expect(startingVersionsTab(undefined, true)).toBe("versions");
    expect(startingVersionsTab("backups", false)).toBe("backups");
  });

  it("sends the key of a click whose outcome is unknown again, also after another tab", async () => {
    renderDialog();
    const click = async () => {
      await chooseManualVersion();
      fireEvent.click(
        await screen.findByRole("button", { name: "Diese Version wiederherstellen" }),
      );
      const dialog = screen.getByRole("alertdialog", { name: "Version wiederherstellen" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Wiederherstellen" }));
      // The confirmation closes on every failure.
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    };
    restore.mockRejectedValue(new NetworkFailure("weg", new TypeError("Failed to fetch")));
    await click();
    // The sheet leaves `inert` a beat after the confirmation left the DOM.
    fireEvent.click(await screen.findByRole("tab", { name: "Automatische Sicherungen" }));
    fireEvent.click(tab("Versionen"));
    await click();
    expect(restore).toHaveBeenCalledTimes(2);
    expect(restore.mock.calls[1][1]).toBe(restore.mock.calls[0][1]);
  });

  it("hands an unclear outcome on, shows its message and no error (T-447)", async () => {
    const lost = new NetworkFailure("Verbindung weg", new TypeError("Failed to fetch"));
    restore.mockRejectedValue(lost);
    const failed = vi.fn(() => true);
    const { onClose } = renderDialog({
      outcome: {
        notice: <p>Ausgang unklar</p>,
        announcement: null,
        unclear: "restore",
        syncStatus: null,
        loads: 0,
        failed,
        synced: () => undefined,
      },
    });
    await chooseManualVersion();
    // The connection hangs: the list is not read again, and the dialog can be left all the same.
    vi.spyOn(quiltorClient.application.history, "log").mockReturnValue(new Promise(() => {}));
    fireEvent.click(screen.getByRole("button", { name: "Diese Version wiederherstellen" }));
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "Wiederherstellen" }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(failed).toHaveBeenCalledWith(
      { kind: "restore", target: expect.stringMatching(/^version:/) },
      lost,
    );
    expect(screen.getByText("Ausgang unklar")).toBeInTheDocument();
    expect(screen.queryByText("Verbindung weg")).toBeNull();
    await waitFor(() => expect(tab("Automatische Sicherungen")).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Dialog schließen" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("stays locked for a second restore when the list of the first one arrives late (T-447)", async () => {
    restore.mockRejectedValueOnce(new NetworkFailure("weg", new TypeError("Failed to fetch")));
    renderDialog({
      outcome: {
        notice: null,
        announcement: null,
        unclear: "restore",
        syncStatus: null,
        loads: 0,
        failed: () => true,
        synced: () => undefined,
      },
    });
    await chooseManualVersion();
    let answerList!: () => void;
    vi.spyOn(history, "log").mockReturnValueOnce(
      new Promise((resolve) => {
        answerList = () => resolve({ ok: true, commits: [beforeRestore, manual] });
      }),
    );
    const confirmRestore = async () => {
      fireEvent.click(
        await screen.findByRole("button", { name: "Diese Version wiederherstellen" }),
      );
      fireEvent.click(
        within(screen.getByRole("alertdialog")).getByRole("button", { name: "Wiederherstellen" }),
      );
    };
    await confirmRestore();
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await waitFor(() => expect(tab("Automatische Sicherungen")).toBeEnabled());

    restore.mockReturnValueOnce(new Promise(() => {}));
    await confirmRestore();
    await waitFor(() => expect(restore).toHaveBeenCalledTimes(2));
    await act(async () => answerList());
    // The late list is there, and the second restore still holds the dialog.
    expect(
      screen.getByRole("button", { name: /Vor Wiederherstellung, 29\.10\.2026/, hidden: true }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("tab", { name: "Automatische Sicherungen", hidden: true }),
    ).toBeDisabled();
  });

  it("keeps the keys of the backups tab while another one is shown", () => {
    hosted.backups.restoreKeys.length = 0;
    renderDialog({ tab: "backups" });
    fireEvent.click(tab("Versionen"));
    fireEvent.click(tab("Automatische Sicherungen"));
    expect(hosted.backups.restoreKeys[0]).toBeInstanceOf(RestoreKeys);
    expect(new Set(hosted.backups.restoreKeys).size).toBe(1);
  });
});

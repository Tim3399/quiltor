import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import {
  ApplicationGatewayError,
  type CloudSyncPreview,
  type CloudSyncStatus,
  NetworkFailure,
  type OutcomeTracking,
  quiltorClient,
  type SyncTarget,
} from "../../platform";
import type { Manuscript } from "../manuscript";
import { CloudDialog } from "./CloudDialog";

const LOCAL_FINGERPRINT = "b".repeat(64);
const REMOTE_SNAPSHOT = "a".repeat(64);

const localManuscript: Manuscript = {
  chapters: [{ id: "local", title: "Lokaler Anfang", body: "Lokaler Text", note: "" }],
  trash: [
    {
      chapter: { id: "local-trash", title: "Lokaler Rest", body: "Verworfen", note: "" },
      deletedAt: "2026-09-19T10:00:00.000Z",
      originalFolderPath: [],
      treeItem: {
        id: "tree-local-trash",
        kind: "chapter",
        chapterId: "local-trash",
        position: 0,
      },
    },
  ],
};

function cloudStatus(overrides: Partial<CloudSyncStatus> = {}): CloudSyncStatus {
  return {
    ok: true,
    configured: true,
    endpoint: "https://cloud.example.test/project",
    mode: "manual",
    state: "conflict",
    localFingerprint: LOCAL_FINGERPRINT,
    baseGeneration: 1,
    remote: { generation: 2, snapshotId: REMOTE_SNAPSHOT },
    lastSyncedAt: "2026-09-19T09:00:00Z",
    account: {
      accountId: "account-1",
      access: "read-write",
      usedBytes: 4096,
      limitBytes: 8192,
      deleteAfter: null,
    },
    ...overrides,
  };
}

function syncTarget(overrides: Partial<SyncTarget> = {}): SyncTarget {
  return {
    ok: true,
    backupUrl: "https://cloud.example.test/project",
    source: "world",
    worldUrl: "https://cloud.example.test/project",
    operatorUrl: "",
    ...overrides,
  };
}

const NO_TARGET = syncTarget({ backupUrl: "", source: "none", worldUrl: "" });

function unconfigured() {
  vi.mocked(quiltorClient.application.synchronization.target).mockResolvedValue(NO_TARGET);
  vi.mocked(quiltorClient.application.backup.loginStatus).mockResolvedValue({
    ok: true,
    configured: false,
    endpoint: "",
    signedIn: false,
  });
  vi.mocked(quiltorClient.application.synchronization.status).mockResolvedValue(
    cloudStatus({
      configured: false,
      endpoint: "",
      state: "unconfigured",
      localFingerprint: "",
      baseGeneration: null,
      remote: { generation: 0, snapshotId: null },
      lastSyncedAt: null,
      account: undefined,
    }),
  );
}

function remotePreview(overrides: Partial<CloudSyncPreview> = {}): CloudSyncPreview {
  return {
    ok: true,
    generation: 2,
    snapshotId: REMOTE_SNAPSHOT,
    documents: {
      manuscript: {
        chapters: [{ id: "remote", title: "Cloud-Anfang", body: "Cloud-Text", note: "" }],
        trash: [
          {
            chapter: { id: "remote-trash", title: "Cloud-Rest", body: "Alt", note: "" },
            deletedAt: "2026-09-18T10:00:00.000Z",
            originalFolderPath: [],
            treeItem: {
              id: "tree-remote-trash",
              kind: "chapter",
              chapterId: "remote-trash",
              position: 0,
            },
          },
        ],
      },
      figures: { nodes: [{ id: "mara", name: "Mara", x: 0, y: 0 }], edges: [] },
      storyboards: { boards: [{ id: "board", title: "Akt Eins" }], nodes: [], edges: [] },
    },
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const NOT_OPENED =
  "Die Anmeldeseite konnte nicht im Browser geöffnet werden. Versuche es noch einmal.";

beforeEach(() => {
  vi.spyOn(quiltorClient.application.backup, "loginStatus").mockResolvedValue({
    ok: true,
    configured: true,
    endpoint: "https://cloud.example.test",
    signedIn: true,
  });
  vi.spyOn(quiltorClient.application.backup, "beginLogin").mockResolvedValue({
    ok: true,
    authorizeUrl: "https://login.example.test/authorize",
    redirectUri: "http://127.0.0.1/callback",
  });
  vi.spyOn(quiltorClient.application.synchronization, "status").mockResolvedValue(cloudStatus());
  vi.spyOn(quiltorClient.application.synchronization, "target").mockResolvedValue(syncTarget());
  vi.spyOn(quiltorClient.application.synchronization, "setTarget").mockResolvedValue(syncTarget());
  vi.spyOn(quiltorClient.application.synchronization, "preview").mockResolvedValue(remotePreview());
  vi.spyOn(quiltorClient.application.synchronization, "synchronize").mockResolvedValue({
    ok: true,
    status: cloudStatus({ state: "synced", baseGeneration: 2 }),
    reloadRequired: false,
  });
  vi.spyOn(quiltorClient.platform.externalNavigation, "open").mockResolvedValue(true);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderDialog({
  flush = vi.fn().mockResolvedValue(undefined),
  onBusyChange = vi.fn(),
  manuscript = localManuscript,
}: {
  flush?: () => Promise<void>;
  onBusyChange?: (busy: boolean) => void;
  manuscript?: Manuscript;
} = {}) {
  return {
    flush,
    onBusyChange,
    ...render(
      <I18nProvider>
        <CloudDialog
          onDocumentsReplaced={vi.fn()}
          flush={flush}
          manuscript={manuscript}
          onBusyChange={onBusyChange}
        />
      </I18nProvider>,
    ),
  };
}

async function inspectConflict() {
  fireEvent.click(await screen.findByRole("button", { name: "Cloud-Fassung zum Vergleich laden" }));
  await screen.findByText("Cloud-Text");
}

const outcomeStub: OutcomeTracking = {
  notice: null,
  announcement: null,
  unclear: null,
  syncStatus: null,
  loads: 0,
  failed: () => false,
  synced: () => undefined,
};

describe("a sync without a confirmation (T-447)", () => {
  const lost = new NetworkFailure("Verbindung weg", new TypeError("Failed to fetch"));
  // The same one at every render, as in the app: a new one reads the status again.
  const flush = async () => undefined;
  const shown = (outcome: OutcomeTracking) => (
    <I18nProvider>
      <CloudDialog
        onDocumentsReplaced={vi.fn()}
        flush={flush}
        manuscript={localManuscript}
        outcome={outcome}
      />
    </I18nProvider>
  );
  const syncButton = () => screen.findByRole("button", { name: "Jetzt synchronisieren" });
  beforeEach(() => {
    vi.mocked(quiltorClient.application.synchronization.status).mockResolvedValue(
      cloudStatus({ state: "local-pending" }),
    );
    vi.mocked(quiltorClient.application.synchronization.synchronize).mockRejectedValue(lost);
  });

  it("claims nothing, gives no advice and waits for the status before the next one", async () => {
    const failed = vi.fn(() => true);
    render(shown({ ...outcomeStub, failed, notice: <p>Ausgang unklar</p> }));
    fireEvent.click(await syncButton());
    await waitFor(() =>
      expect(failed).toHaveBeenCalledWith({ kind: "sync", action: "sync" }, lost),
    );
    expect(screen.getByText("Ausgang unklar")).toBeVisible();
    expect(screen.queryByText("Verbindung weg")).toBeNull();
    expect(screen.queryByText(/aktualisiere anschließend den Status/)).toBeNull();
    expect(screen.queryByText(/bleibt erhalten/)).toBeNull();
    await waitFor(() => expect(screen.queryByText("Cloud-Stand wird geprüft …")).toBeNull());
    expect(await syncButton()).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Status aktualisieren" }));
    await waitFor(async () => expect(await syncButton()).toBeEnabled());
  });

  it("reports a sync that was confirmed, and only that one (F-447-8)", async () => {
    const synced = vi.fn();
    render(shown({ ...outcomeStub, failed: () => true, synced }));
    fireEvent.click(await syncButton());
    await waitFor(async () => expect(await syncButton()).toBeDisabled());
    expect(synced).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Status aktualisieren" }));
    await waitFor(async () => expect(await syncButton()).toBeEnabled());
    vi.mocked(quiltorClient.application.synchronization.synchronize).mockResolvedValue({
      ok: true,
      status: cloudStatus({ state: "synced" }),
      reloadRequired: false,
    });
    fireEvent.click(await syncButton());
    await waitFor(() => expect(synced).toHaveBeenCalledOnce());
  });

  it("shows the status the check found out, with its choice", async () => {
    const outcome = { ...outcomeStub, failed: () => true };
    const { rerender } = render(shown(outcome));
    fireEvent.click(await syncButton());
    await waitFor(async () => expect(await syncButton()).toBeDisabled());
    rerender(shown({ ...outcome, syncStatus: cloudStatus({ state: "conflict" }) }));
    expect(
      await screen.findByRole("button", { name: "Cloud-Fassung zum Vergleich laden" }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Jetzt synchronisieren" })).toBeNull();
  });

  it("keeps the error and its advice where the outcome is known", async () => {
    render(shown(outcomeStub));
    fireEvent.click(await syncButton());
    expect(await screen.findByText("Verbindung weg")).toBeVisible();
    expect(screen.getByText(/aktualisiere anschließend den Status/)).toBeVisible();
    expect(screen.queryByText(/bleibt erhalten/)).toBeNull();
  });

  it("reads the status again after a load, but only once when it opens after one", async () => {
    const status = vi.mocked(quiltorClient.application.synchronization.status);
    const { rerender } = render(shown({ ...outcomeStub, loads: 1 }));
    await syncButton();
    await waitFor(async () => expect(await syncButton()).toBeEnabled());
    expect(status).toHaveBeenCalledTimes(1);
    rerender(shown({ ...outcomeStub, loads: 2 }));
    await waitFor(() => expect(status).toHaveBeenCalledTimes(2));
  });
});

describe("CloudDialog", () => {
  it("offers an explicit reviewed choice when this device has no shared baseline", async () => {
    vi.mocked(quiltorClient.application.synchronization.status).mockResolvedValue(
      cloudStatus({ state: "unlinked", baseGeneration: null, lastSyncedAt: null }),
    );
    renderDialog();
    expect(await screen.findByText("Dieses Gerät wurde noch nicht abgeglichen")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Jetzt synchronisieren" })).not.toBeInTheDocument();
    const choose = screen.getByRole("button", { name: "Cloud-Fassung übernehmen" });
    expect(choose).toBeDisabled();
    await inspectConflict();
    expect(choose).toBeEnabled();
  });
  it("performs no cloud read or mutation when the initial flush fails", async () => {
    renderDialog({ flush: vi.fn().mockRejectedValue(new Error("Entwurf konnte nicht sichern")) });

    expect(await screen.findByRole("alert")).toHaveTextContent("Entwurf konnte nicht sichern");
    expect(quiltorClient.application.backup.loginStatus).not.toHaveBeenCalled();
    expect(quiltorClient.application.synchronization.status).not.toHaveBeenCalled();
    expect(quiltorClient.application.synchronization.preview).not.toHaveBeenCalled();
    expect(quiltorClient.application.synchronization.synchronize).not.toHaveBeenCalled();
  });

  it("explains in a muted sentence what syncing does and that the author starts it", async () => {
    unconfigured();
    renderDialog();
    const intro = await screen.findByText(
      "Der Abgleich überträgt deine Versionen zu einem Server, damit du auf anderen Geräten weiterschreiben kannst. Er startet nur, wenn du ihn auslöst.",
    );
    expect(intro).toBeVisible();
    expect(intro).toHaveClass("muted");
  });

  it("explains unconfigured cloud without weakening local independence", async () => {
    unconfigured();
    renderDialog();

    expect(await screen.findByText("Keine Cloud eingerichtet")).toBeVisible();
    expect(
      screen.getByText(/Schreiben, Papierkorb, Wiederherstellung und Projektexport/),
    ).toBeVisible();
    expect(screen.getByText("Noch kein Abgleich eingerichtet.")).toBeVisible();
    expect(screen.getByText(/Projekte lassen sich auch per Export übertragen/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Abgleich einrichten" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Jetzt synchronisieren" })).not.toBeInTheDocument();
    expect(quiltorClient.application.backup.beginLogin).not.toHaveBeenCalled();
  });

  it("sets up a target, then asks the server again where it stands", async () => {
    unconfigured();
    const flush = vi.fn().mockResolvedValue(undefined);
    renderDialog({ flush });
    const field = await screen.findByLabelText("Adresse des Servers");
    vi.mocked(quiltorClient.application.synchronization.target).mockResolvedValue(syncTarget());
    vi.mocked(quiltorClient.application.backup.loginStatus).mockResolvedValue({
      ok: true,
      configured: true,
      endpoint: "https://cloud.example.test/project",
      signedIn: false,
    });

    fireEvent.change(field, { target: { value: "  https://cloud.example.test/project  " } });
    fireEvent.click(screen.getByRole("button", { name: "Abgleich einrichten" }));

    expect(await screen.findByText(/Ziel gespeichert/)).toBeVisible();
    expect(quiltorClient.application.synchronization.setTarget).toHaveBeenCalledWith(
      "https://cloud.example.test/project",
    );
    // The address is not project content: setting it saves nothing first.
    expect(flush).toHaveBeenCalledOnce();
    expect(quiltorClient.application.synchronization.target).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("Noch kein Abgleich eingerichtet.")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Bei der Sicherung anmelden" })).toBeVisible();
  });

  it("keeps the form and shows the server's reason when an address is refused", async () => {
    unconfigured();
    vi.mocked(quiltorClient.application.synchronization.setTarget).mockRejectedValue(
      new ApplicationGatewayError("Diese Adresse passt nicht.", "sync.target_invalid"),
    );
    renderDialog();
    fireEvent.change(await screen.findByLabelText("Adresse des Servers"), {
      target: { value: "http://cloud.example.test" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Abgleich einrichten" }));

    expect(await screen.findByText("Diese Adresse passt nicht.")).toBeVisible();
    expect(screen.getByLabelText("Adresse des Servers")).toHaveValue("http://cloud.example.test");
    expect(screen.queryByText(/Ziel gespeichert/)).not.toBeInTheDocument();
  });

  it("names an operator default as such and lets the project override it", async () => {
    vi.mocked(quiltorClient.application.synchronization.target).mockResolvedValue(
      syncTarget({
        backupUrl: "https://operator.example",
        source: "operator",
        worldUrl: "",
        operatorUrl: "https://operator.example",
      }),
    );
    renderDialog();

    expect(await screen.findByText(/Vom Betreiber vorgegeben/)).toBeVisible();
    expect(screen.queryByText("Noch kein Abgleich eingerichtet.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("Ziel ändern"));
    expect(screen.getByLabelText("Adresse des Servers")).toHaveValue("");
    // Nothing of the project to remove: the operator default is not stored in the project.
    expect(screen.queryByRole("button", { name: "Ziel entfernen" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Vorgabe des Betreibers verwenden" }),
    ).not.toBeInTheDocument();
  });

  it("removes the project's own target in place, as part of the form, without a confirmation", async () => {
    renderDialog();
    fireEvent.click(await screen.findByText("Ziel ändern"));
    const remove = screen.getByRole("button", { name: "Ziel entfernen" });

    // A target is a setting, not an element: no red delete button, no element delete scope.
    expect(remove).not.toHaveAttribute("data-delete-scope");
    expect(remove).not.toHaveAttribute("data-tone", "danger");
    expect(remove.closest("form")).toHaveClass("cloud-sync__target");

    // Re-entering the address undoes it, so it applies at once instead of asking first.
    vi.mocked(quiltorClient.application.synchronization.target).mockResolvedValue(NO_TARGET);
    fireEvent.click(remove);
    expect(screen.queryByRole("dialog", { name: /entfernen/ })).not.toBeInTheDocument();
    await waitFor(() =>
      expect(quiltorClient.application.synchronization.setTarget).toHaveBeenCalledWith(""),
    );
    expect(await screen.findByText(/Ziel entfernt/)).toBeVisible();
  });

  it("returns a project that overrides the operator to the operator default", async () => {
    vi.mocked(quiltorClient.application.synchronization.target).mockResolvedValue(
      syncTarget({ operatorUrl: "https://operator.example" }),
    );
    renderDialog();
    fireEvent.click(await screen.findByText("Ziel ändern"));
    fireEvent.click(screen.getByRole("button", { name: "Vorgabe des Betreibers verwenden" }));
    await waitFor(() =>
      expect(quiltorClient.application.synchronization.setTarget).toHaveBeenCalledWith(""),
    );
  });

  it("offers a separate login for a configured signed-out target", async () => {
    vi.mocked(quiltorClient.application.backup.loginStatus).mockResolvedValue({
      ok: true,
      configured: true,
      endpoint: "https://cloud.example.test",
      signedIn: false,
    });
    renderDialog();

    fireEvent.click(await screen.findByRole("button", { name: "Bei der Sicherung anmelden" }));
    await waitFor(() => expect(quiltorClient.application.backup.beginLogin).toHaveBeenCalledOnce());
    expect(quiltorClient.platform.externalNavigation.open).toHaveBeenCalledWith(
      "https://login.example.test/authorize",
    );
    expect(quiltorClient.application.synchronization.status).not.toHaveBeenCalled();
    expect(quiltorClient.application.synchronization.synchronize).not.toHaveBeenCalled();
    expect(screen.queryByText(NOT_OPENED)).toBeNull();
  });

  it("says that the sign-in page could not be opened, until a click opens it", async () => {
    vi.mocked(quiltorClient.application.backup.loginStatus).mockResolvedValue({
      ok: true,
      configured: true,
      endpoint: "https://cloud.example.test",
      signedIn: false,
    });
    vi.mocked(quiltorClient.platform.externalNavigation.open).mockResolvedValueOnce(false);
    renderDialog();
    const signIn = await screen.findByRole("button", { name: "Bei der Sicherung anmelden" });

    fireEvent.click(signIn);
    // One alert of its own, in the tone of a failure, and not inside the hint's box.
    const failure = (await screen.findByText(NOT_OPENED)).closest('[role="alert"]');
    expect(failure?.getAttribute("data-tone")).toBe("danger");
    const alerts = screen.getAllByRole("alert");
    expect(alerts.filter((alert) => alert.textContent?.includes(NOT_OPENED))).toEqual([failure]);
    expect(failure?.querySelector('[role="alert"]')).toBeNull();

    await waitFor(() => expect((signIn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(signIn);
    await waitFor(() => expect(screen.queryByText(NOT_OPENED)).toBeNull());
    expect(quiltorClient.platform.externalNavigation.open).toHaveBeenCalledTimes(2);
  });

  it("presents the standing sign-in hint as a note, not as an alert", async () => {
    vi.mocked(quiltorClient.application.backup.loginStatus).mockResolvedValue({
      ok: true,
      configured: true,
      endpoint: "https://cloud.example.test",
      signedIn: false,
    });
    renderDialog();

    const note = await screen.findByRole("note");

    expect(note.textContent).toContain("noch nicht angemeldet");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("takes the sentence away at the next click, also when that one fails earlier", async () => {
    vi.mocked(quiltorClient.application.backup.loginStatus).mockResolvedValue({
      ok: true,
      configured: true,
      endpoint: "https://cloud.example.test",
      signedIn: false,
    });
    vi.mocked(quiltorClient.platform.externalNavigation.open).mockResolvedValueOnce(false);
    renderDialog();
    const signIn = await screen.findByRole("button", { name: "Bei der Sicherung anmelden" });
    fireEvent.click(signIn);
    await screen.findByText(NOT_OPENED);
    await waitFor(() => expect((signIn as HTMLButtonElement).disabled).toBe(false));

    vi.mocked(quiltorClient.application.backup.beginLogin).mockRejectedValueOnce(
      new Error("Anmeldung nicht begonnen"),
    );
    fireEvent.click(signIn);

    await screen.findByText("Anmeldung nicht begonnen");
    expect(screen.queryByText(NOT_OPENED)).toBeNull();
    expect(quiltorClient.platform.externalNavigation.open).toHaveBeenCalledTimes(1);
  });

  describe("signing out", () => {
    const openDetails = async () => fireEvent.click(await screen.findByText("Technische Details"));

    it("offers it only while signed in, then asks again for the sign-in status", async () => {
      const signOut = vi
        .spyOn(quiltorClient.application.backup, "signOut")
        .mockResolvedValue({ ok: true } as Awaited<
          ReturnType<typeof quiltorClient.application.backup.signOut>
        >);
      renderDialog();
      await openDetails();
      const loginStatus = vi.mocked(quiltorClient.application.backup.loginStatus);
      const loadsBefore = loginStatus.mock.calls.length;
      loginStatus.mockResolvedValue({
        ok: true,
        configured: true,
        endpoint: "https://cloud.example.test",
        signedIn: false,
      });
      fireEvent.click(screen.getByRole("button", { name: "Abmelden" }));
      await waitFor(() => expect(signOut).toHaveBeenCalledOnce());
      await waitFor(() => expect(loginStatus.mock.calls.length).toBeGreaterThan(loadsBefore));
      // The tab now asks for the sign-in instead.
      expect(
        await screen.findByRole("button", { name: "Bei der Sicherung anmelden" }),
      ).toBeVisible();
      expect(screen.queryByText("Technische Details")).not.toBeInTheDocument();
    });

    it("is not offered when signed out", async () => {
      vi.mocked(quiltorClient.application.backup.loginStatus).mockResolvedValue({
        ok: true,
        configured: true,
        endpoint: "https://cloud.example.test",
        signedIn: false,
      });
      renderDialog();
      await screen.findByRole("button", { name: "Bei der Sicherung anmelden" });
      expect(screen.queryByRole("button", { name: "Abmelden" })).not.toBeInTheDocument();
    });

    it("shows a failed sign-out and keeps the details", async () => {
      vi.spyOn(quiltorClient.application.backup, "signOut").mockRejectedValue(
        new Error("Endpoint not reachable"),
      );
      renderDialog();
      await openDetails();
      fireEvent.click(screen.getByRole("button", { name: "Abmelden" }));
      expect(await screen.findByText("Endpoint not reachable")).toBeVisible();
      expect(screen.getByRole("button", { name: "Abmelden" })).toBeEnabled();
    });

    it("signs out once however often it is pressed", async () => {
      const pending = deferred<{ ok: true }>();
      const signOut = vi
        .spyOn(quiltorClient.application.backup, "signOut")
        .mockReturnValue(
          pending.promise as ReturnType<typeof quiltorClient.application.backup.signOut>,
        );
      renderDialog();
      await openDetails();
      const button = screen.getByRole("button", { name: "Abmelden" });
      fireEvent.click(button);
      fireEvent.click(button);
      await waitFor(() => expect(signOut).toHaveBeenCalledOnce());
      pending.resolve({ ok: true });
    });
  });

  it("cannot resolve a conflict until a preview matches the current remote head", async () => {
    vi.mocked(quiltorClient.application.synchronization.preview).mockResolvedValue(
      remotePreview({ generation: 3, snapshotId: "c".repeat(64) }),
    );
    renderDialog();

    const keepLocal = await screen.findByRole("button", { name: "Lokale Fassung übernehmen" });
    const useRemote = screen.getByRole("button", { name: "Cloud-Fassung übernehmen" });
    expect(keepLocal).toBeDisabled();
    expect(useRemote).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Cloud-Fassung zum Vergleich laden" }));

    await waitFor(() =>
      expect(quiltorClient.application.synchronization.status).toHaveBeenCalledTimes(2),
    );
    expect(screen.queryByText("Cloud-Text")).not.toBeInTheDocument();
    expect(keepLocal).toBeDisabled();
    expect(useRemote).toBeDisabled();
    expect(quiltorClient.application.synchronization.synchronize).not.toHaveBeenCalled();
  });

  it("compares local and trashed chapters and sends the guarded local choice after confirmation", async () => {
    renderDialog();
    await inspectConflict();

    fireEvent.click(screen.getByText("Lokaler Anfang"));
    fireEvent.click(screen.getByText("Lokaler Rest · Im Papierkorb"));
    fireEvent.click(screen.getByText("Cloud-Anfang"));
    fireEvent.click(screen.getByText("Cloud-Rest · Im Papierkorb"));
    expect(screen.getByText("Lokaler Text")).toBeVisible();
    expect(screen.getByText("Lokaler Rest · Im Papierkorb")).toBeVisible();
    expect(screen.getByText("Cloud-Text")).toBeVisible();
    expect(screen.getByText("Cloud-Rest · Im Papierkorb")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Lokale Fassung übernehmen" }));
    const confirmation = screen.getByRole("alertdialog", { name: "Lokale Fassung übernehmen" });
    expect(quiltorClient.application.synchronization.synchronize).not.toHaveBeenCalled();
    fireEvent.click(within(confirmation).getByRole("button", { name: "Diese Fassung übernehmen" }));

    await waitFor(() =>
      expect(quiltorClient.application.synchronization.synchronize).toHaveBeenCalledWith({
        action: "keep-local",
        expectedGeneration: 2,
        expectedLocalFingerprint: LOCAL_FINGERPRINT,
      }),
    );
  });

  it("lists a chapter without a title by that name, also in the trash", async () => {
    const [chapter] = localManuscript.chapters;
    const [trashed] = localManuscript.trash ?? [];
    renderDialog({
      manuscript: {
        chapters: [{ ...chapter, title: "" }],
        trash: [{ ...trashed, chapter: { ...trashed.chapter, title: "" } }],
      },
    });
    await inspectConflict();

    expect(screen.getByText("Ohne Titel")).toBeInTheDocument();
    expect(screen.getByText("Ohne Titel · Im Papierkorb")).toBeInTheDocument();
  });

  it("invalidates a loaded preview when status is refreshed", async () => {
    renderDialog();
    await inspectConflict();

    fireEvent.click(screen.getByRole("button", { name: "Status aktualisieren" }));
    await waitFor(() => expect(screen.queryByText("Cloud-Text")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Lokale Fassung übernehmen" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cloud-Fassung übernehmen" })).toBeDisabled();
    expect(quiltorClient.application.synchronization.status).toHaveBeenCalledTimes(2);
  });

  it("retains remote metadata after a failed transfer without claiming synchronization", async () => {
    vi.mocked(quiltorClient.application.synchronization.status).mockResolvedValue(
      cloudStatus({ state: "remote-pending" }),
    );
    vi.mocked(quiltorClient.application.synchronization.synchronize).mockRejectedValue(
      new Error("Cloud ist nicht erreichbar"),
    );
    renderDialog();

    fireEvent.click(await screen.findByRole("button", { name: "Jetzt synchronisieren" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Cloud ist nicht erreichbar");
    expect(screen.getByText("https://cloud.example.test/project")).toBeVisible();
    expect(screen.getByText(/4\.096 Bytes belegt/)).toBeVisible();
    expect(screen.queryByText("Projektstand mit der Cloud abgeglichen")).not.toBeInTheDocument();
  });

  it("blocks read-only uploads while allowing a confirmed remote restore", async () => {
    vi.mocked(quiltorClient.application.synchronization.status).mockResolvedValue(
      cloudStatus({
        account: {
          accountId: "account-read-only",
          access: "read-only",
          usedBytes: 4096,
          limitBytes: null,
          deleteAfter: null,
        },
      }),
    );
    renderDialog();
    await inspectConflict();

    expect(screen.getByRole("button", { name: "Lokale Fassung übernehmen" })).toBeDisabled();
    const useRemote = screen.getByRole("button", { name: "Cloud-Fassung übernehmen" });
    expect(useRemote).toBeEnabled();
    fireEvent.click(useRemote);
    fireEvent.click(
      within(screen.getByRole("alertdialog", { name: "Cloud-Fassung übernehmen" })).getByRole(
        "button",
        { name: "Diese Fassung übernehmen" },
      ),
    );

    await waitFor(() =>
      expect(quiltorClient.application.synchronization.synchronize).toHaveBeenCalledWith({
        action: "use-remote",
        expectedGeneration: 2,
        expectedLocalFingerprint: LOCAL_FINGERPRINT,
      }),
    );
  });

  it("locks closing and duplicate pulls after a confirmed restore until reload", async () => {
    const pending = deferred<{
      ok: true;
      status: CloudSyncStatus;
      reloadRequired: boolean;
    }>();
    vi.mocked(quiltorClient.application.synchronization.synchronize).mockReturnValue(
      pending.promise,
    );
    const { onBusyChange } = renderDialog();
    await inspectConflict();
    fireEvent.click(screen.getByRole("button", { name: "Cloud-Fassung übernehmen" }));
    fireEvent.click(
      within(screen.getByRole("alertdialog", { name: "Cloud-Fassung übernehmen" })).getByRole(
        "button",
        { name: "Diese Fassung übernehmen" },
      ),
    );
    await waitFor(() =>
      expect(quiltorClient.application.synchronization.synchronize).toHaveBeenCalledOnce(),
    );

    expect(onBusyChange).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByRole("button", { name: "Cloud-Fassung übernehmen" }));
    expect(quiltorClient.application.synchronization.synchronize).toHaveBeenCalledOnce();

    pending.resolve({
      ok: true,
      status: cloudStatus({ state: "synced", baseGeneration: 2 }),
      reloadRequired: true,
    });
    expect(await screen.findByRole("button", { name: "Quiltor neu laden" })).toBeVisible();
    expect(onBusyChange).toHaveBeenLastCalledWith(true);
    expect(
      screen.queryByRole("button", { name: "Cloud-Fassung übernehmen" }),
    ).not.toBeInTheDocument();
  });

  it("does not start a second mutation while synchronization is pending", async () => {
    vi.mocked(quiltorClient.application.synchronization.status).mockResolvedValue(
      cloudStatus({ state: "local-pending" }),
    );
    const pending = deferred<{
      ok: true;
      status: CloudSyncStatus;
      reloadRequired: boolean;
    }>();
    vi.mocked(quiltorClient.application.synchronization.synchronize).mockReturnValue(
      pending.promise,
    );
    renderDialog();

    const sync = await screen.findByRole("button", { name: "Jetzt synchronisieren" });
    fireEvent.click(sync);
    fireEvent.click(sync);
    await waitFor(() =>
      expect(quiltorClient.application.synchronization.synchronize).toHaveBeenCalledOnce(),
    );
    pending.resolve({
      ok: true,
      status: cloudStatus({ state: "synced", baseGeneration: 2 }),
      reloadRequired: false,
    });
    await waitFor(() => expect(sync).toBeEnabled());
  });

  it("blocks stale editing when applying and rollback cannot confirm the active version", async () => {
    vi.mocked(quiltorClient.application.synchronization.status).mockResolvedValue(
      cloudStatus({ state: "remote-pending" }),
    );
    vi.mocked(quiltorClient.application.synchronization.synchronize).mockRejectedValue(
      new ApplicationGatewayError("Projektstand muss geprüft werden.", "sync.recovery_required"),
    );
    const { onBusyChange } = renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: "Jetzt synchronisieren" }));
    expect(await screen.findByText("Projektstand muss geprüft werden.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Quiltor neu laden" })).toBeEnabled();
    expect(onBusyChange).toHaveBeenLastCalledWith(true);
    expect(screen.queryByText(/Dein lokaler Stand bleibt erhalten/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Der Cloud-Stand wurde übernommen/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Status aktualisieren" })).not.toBeInTheDocument();
  });

  it("requires reload after a committed pull whose baseline could not be saved", async () => {
    vi.mocked(quiltorClient.application.synchronization.status).mockResolvedValue(
      cloudStatus({ state: "remote-pending" }),
    );
    vi.mocked(quiltorClient.application.synchronization.synchronize).mockResolvedValue({
      ok: true,
      status: cloudStatus({ state: "unlinked", baseGeneration: null }),
      reloadRequired: true,
      warnings: ["sync.state_not_saved"],
    });
    const { onBusyChange } = renderDialog();
    fireEvent.click(await screen.findByRole("button", { name: "Jetzt synchronisieren" }));
    expect(
      await screen.findByText(/Status konnte lokal nicht vollständig gespeichert/),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Quiltor neu laden" })).toBeEnabled();
    expect(onBusyChange).toHaveBeenLastCalledWith(true);
    expect(screen.queryByRole("button", { name: "Jetzt synchronisieren" })).not.toBeInTheDocument();
  });
});

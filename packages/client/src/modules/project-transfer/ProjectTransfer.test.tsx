import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, uiLocaleStorageKey } from "../../i18n";
import { ApplicationGatewayError, quiltorClient } from "../../platform";
import { ProjectExportDialog } from "./ProjectExportDialog";
import { ProjectImportDialog } from "./ProjectImportDialog";

const preview = (title: string) => ({
  title,
  counts: {
    chapters: 4,
    bookChapters: 2,
    setAsideChapters: 1,
    trashedChapters: 1,
    figures: 3,
    storyboards: 2,
    images: 5,
  },
  includes: { trash: true as const, history: false as const },
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function choose(file: File) {
  fireEvent.change(screen.getByLabelText("Projektdatei"), { target: { files: [file] } });
}

describe("project import", () => {
  describe("the key of an import (T-431)", () => {
    const imported = {
      id: "new-world",
      title: "Sicher geprüft",
      backupUrl: "",
      updated: "2026-09-19T12:00:00Z",
    };

    function arrange() {
      vi.spyOn(quiltorClient.application.projectTransfer, "preview").mockResolvedValue({
        ok: true,
        preview: preview(imported.title),
      });
      let counter = 0;
      vi.spyOn(quiltorClient.application.projectTransfer, "createRequestKey").mockImplementation(
        () => `key-${++counter}-abcdef`,
      );
      return vi.spyOn(quiltorClient.application.projectTransfer, "importProject");
    }

    async function importOnce() {
      fireEvent.click(await screen.findByRole("button", { name: "Als neues Projekt importieren" }));
    }

    it("sends the same key again after a lost answer", async () => {
      const publish = arrange();
      publish
        .mockRejectedValueOnce(new TypeError("Failed to fetch"))
        .mockResolvedValueOnce({ ok: true, world: imported });
      render(
        <I18nProvider>
          <ProjectImportDialog
            onImported={vi.fn().mockResolvedValue(undefined)}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
      choose(new File(["archive"], "project.quiltor"));
      await importOnce();
      expect(await screen.findByRole("alert")).toHaveTextContent("Failed to fetch");
      await importOnce();
      await waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
      expect(publish.mock.calls.map((call) => call[1])).toEqual(["key-1-abcdef", "key-1-abcdef"]);
    });

    it("takes a new key for another file", async () => {
      const publish = arrange();
      publish
        .mockRejectedValueOnce(new TypeError("Failed to fetch"))
        .mockResolvedValueOnce({ ok: true, world: imported });
      render(
        <I18nProvider>
          <ProjectImportDialog
            onImported={vi.fn().mockResolvedValue(undefined)}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
      choose(new File(["one"], "one.quiltor"));
      await importOnce();
      await screen.findByRole("alert");
      choose(new File(["two"], "two.quiltor"));
      await importOnce();
      await waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
      expect(publish.mock.calls.map((call) => call[1])).toEqual(["key-1-abcdef", "key-2-abcdef"]);
    });

    it("takes a new key once when an earlier attempt blocks the import", async () => {
      const publish = arrange();
      publish
        .mockRejectedValueOnce(new ApplicationGatewayError("blockiert", "world.request_claimed"))
        .mockResolvedValueOnce({ ok: true, world: imported });
      const onImported = vi.fn().mockResolvedValue(undefined);
      render(
        <I18nProvider>
          <ProjectImportDialog onImported={onImported} onClose={vi.fn()} />
        </I18nProvider>,
      );
      choose(new File(["archive"], "project.quiltor"));
      await importOnce();
      await waitFor(() => expect(onImported).toHaveBeenCalledWith(imported));
      expect(publish.mock.calls.map((call) => call[1])).toEqual(["key-1-abcdef", "key-2-abcdef"]);
    });

    it("tries only once more when the import stays blocked", async () => {
      const publish = arrange();
      publish.mockRejectedValue(new ApplicationGatewayError("blockiert", "world.request_claimed"));
      render(
        <I18nProvider>
          <ProjectImportDialog onImported={vi.fn()} onClose={vi.fn()} />
        </I18nProvider>,
      );
      choose(new File(["archive"], "project.quiltor"));
      await importOnce();
      expect(await screen.findByRole("alert")).toHaveTextContent("blockiert");
      expect(publish).toHaveBeenCalledTimes(2);
    });
  });

  it("rejects an oversized archive before sending it for preview", async () => {
    const inspect = vi.spyOn(quiltorClient.application.projectTransfer, "preview");
    render(
      <I18nProvider>
        <ProjectImportDialog onImported={vi.fn()} onClose={vi.fn()} />
      </I18nProvider>,
    );
    const oversized = new File([], "too-large.quiltor");
    Object.defineProperty(oversized, "size", { value: 64 * 1024 * 1024 + 1 });
    choose(oversized);
    expect(await screen.findByRole("alert")).toHaveTextContent("größer als 64 MiB");
    expect(inspect).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Als neues Projekt importieren" })).toBeDisabled();
  });

  it("authorizes import only from the latest completed preview", async () => {
    let resolveFirst!: (value: { ok: true; preview: ReturnType<typeof preview> }) => void;
    const first = new Promise<{ ok: true; preview: ReturnType<typeof preview> }>((resolve) => {
      resolveFirst = resolve;
    });
    const inspect = vi
      .spyOn(quiltorClient.application.projectTransfer, "preview")
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce({ ok: true, preview: preview("Neue Fassung") });
    const onImported = vi.fn().mockResolvedValue(undefined);
    render(
      <I18nProvider>
        <ProjectImportDialog onImported={onImported} onClose={vi.fn()} />
      </I18nProvider>,
    );

    choose(new File(["first"], "first.quiltor"));
    choose(new File(["second"], "second.quiltor"));
    expect(await screen.findByText("Neue Fassung")).toBeInTheDocument();
    resolveFirst({ ok: true, preview: preview("Veraltete Fassung") });
    await waitFor(() => expect(inspect).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("Veraltete Fassung")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Als neues Projekt importieren" })).toBeEnabled();
  });

  it("retains the reviewed archive after an import failure", async () => {
    vi.spyOn(quiltorClient.application.projectTransfer, "preview").mockResolvedValue({
      ok: true,
      preview: preview("Sicher geprüft"),
    });
    vi.spyOn(quiltorClient.application.projectTransfer, "importProject").mockRejectedValue(
      new Error("Import fehlgeschlagen"),
    );
    render(
      <I18nProvider>
        <ProjectImportDialog onImported={vi.fn()} onClose={vi.fn()} />
      </I18nProvider>,
    );
    choose(new File(["archive"], "project.quiltor"));
    fireEvent.click(await screen.findByRole("button", { name: "Als neues Projekt importieren" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Import fehlgeschlagen");
    expect(screen.getByText("Sicher geprüft")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Als neues Projekt importieren" })).toBeEnabled();
  });

  it("retries opening a committed import without publishing a duplicate project", async () => {
    const imported = {
      id: "new-world",
      title: "Sicher geprüft",
      backupUrl: "",
      updated: "2026-09-19T12:00:00Z",
    };
    vi.spyOn(quiltorClient.application.projectTransfer, "preview").mockResolvedValue({
      ok: true,
      preview: preview(imported.title),
    });
    const publish = vi
      .spyOn(quiltorClient.application.projectTransfer, "importProject")
      .mockResolvedValue({ ok: true, world: imported });
    const onImported = vi
      .fn()
      .mockRejectedValueOnce(new Error("opening failed"))
      .mockResolvedValueOnce(undefined);
    const onClose = vi.fn();
    render(
      <I18nProvider>
        <ProjectImportDialog onImported={onImported} onClose={onClose} />
      </I18nProvider>,
    );
    choose(new File(["archive"], "project.quiltor"));
    fireEvent.click(await screen.findByRole("button", { name: "Als neues Projekt importieren" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("wurde importiert");
    fireEvent.click(screen.getByRole("button", { name: "Importiertes Projekt öffnen" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(publish).toHaveBeenCalledOnce();
    expect(onImported).toHaveBeenCalledTimes(2);
  });

  it("cannot close while a publishing request may still open the imported project", async () => {
    let finishImport!: (value: {
      ok: true;
      world: { id: string; title: string; backupUrl: string; updated: string };
    }) => void;
    vi.spyOn(quiltorClient.application.projectTransfer, "preview").mockResolvedValue({
      ok: true,
      preview: preview("Wartendes Projekt"),
    });
    vi.spyOn(quiltorClient.application.projectTransfer, "importProject").mockReturnValue(
      new Promise((resolve) => {
        finishImport = resolve;
      }),
    );
    const onClose = vi.fn();
    render(
      <I18nProvider>
        <ProjectImportDialog onImported={vi.fn()} onClose={onClose} />
      </I18nProvider>,
    );
    choose(new File(["archive"], "project.quiltor"));
    fireEvent.click(await screen.findByRole("button", { name: "Als neues Projekt importieren" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Abbrechen" })).toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "Dialog schließen" }));
    expect(onClose).not.toHaveBeenCalled();

    finishImport({
      ok: true,
      world: {
        id: "new-world",
        title: "Wartendes Projekt",
        backupUrl: "",
        updated: "2026-09-19T12:00:00Z",
      },
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });
});

describe("project export", () => {
  it("flushes first and keeps the dialog open when native saving is cancelled", async () => {
    const flush = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(quiltorClient.application.projectTransfer, "exportProject").mockResolvedValue(
      new Blob(["archive"], { type: "application/zip" }),
    );
    const save = vi
      .spyOn(quiltorClient.platform.files, "save")
      .mockResolvedValue({ status: "cancelled" });
    const onClose = vi.fn();
    render(
      <I18nProvider>
        <ProjectExportDialog worldId="world-1" flush={flush} onClose={onClose} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Projektdatei speichern" }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith("Quiltor-Projekt.quiltor", expect.any(Blob)),
    );
    expect(flush).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Quiltor-Projekt exportieren" })).toBeInTheDocument();
  });

  it("names the file in the interface language (T-299)", async () => {
    localStorage.setItem(uiLocaleStorageKey, "en");
    try {
      vi.spyOn(quiltorClient.application.projectTransfer, "exportProject").mockResolvedValue(
        new Blob(["archive"]),
      );
      const save = vi
        .spyOn(quiltorClient.platform.files, "save")
        .mockResolvedValue({ status: "saved" });
      render(
        <I18nProvider>
          <ProjectExportDialog worldId="world-1" flush={vi.fn()} onClose={vi.fn()} />
        </I18nProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Save project file" }));
      await waitFor(() =>
        expect(save).toHaveBeenCalledWith("Quiltor-Project.quiltor", expect.any(Blob)),
      );
    } finally {
      localStorage.removeItem(uiLocaleStorageKey);
    }
  });

  it("keeps export available after a native save failure", async () => {
    vi.spyOn(quiltorClient.application.projectTransfer, "exportProject").mockResolvedValue(
      new Blob(["archive"], { type: "application/zip" }),
    );
    vi.spyOn(quiltorClient.platform.files, "save").mockResolvedValue({
      status: "failed",
      error: "Datenträger voll",
    });
    render(
      <I18nProvider>
        <ProjectExportDialog worldId="world-1" flush={vi.fn()} onClose={vi.fn()} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Projektdatei speichern" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Datenträger voll");
    expect(screen.getByRole("button", { name: "Projektdatei speichern" })).toBeEnabled();
  });

  it("names a desktop save failure by its code", async () => {
    vi.spyOn(quiltorClient.application.projectTransfer, "exportProject").mockResolvedValue(
      new Blob(["archive"], { type: "application/zip" }),
    );
    vi.spyOn(quiltorClient.platform.files, "save").mockResolvedValue({
      status: "failed",
      code: "file.write_failed",
    });
    render(
      <I18nProvider>
        <ProjectExportDialog worldId="world-1" flush={vi.fn()} onClose={vi.fn()} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Projektdatei speichern" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Die Datei konnte nicht geschrieben werden.",
    );
  });

  it("keeps its own sentence for a code it has no words for", async () => {
    vi.spyOn(quiltorClient.application.projectTransfer, "exportProject").mockResolvedValue(
      new Blob(["archive"], { type: "application/zip" }),
    );
    vi.spyOn(quiltorClient.platform.files, "save").mockResolvedValue({
      status: "failed",
      code: "file.decode_failed",
    });
    render(
      <I18nProvider>
        <ProjectExportDialog worldId="world-1" flush={vi.fn()} onClose={vi.fn()} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Projektdatei speichern" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Die Projektdatei konnte nicht gespeichert werden.",
    );
  });
});

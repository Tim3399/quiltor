import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../../i18n";
import type { DamagedWorldSources, WorldInfo } from "../model";
import type { DamagedWorldActions } from "./DamagedWorldEntry";
import { WorldGate } from "./WorldGate";

afterEach(cleanup);

const damaged: WorldInfo = {
  id: "d",
  title: "Kaputte Welt",
  backupUrl: "",
  updated: "2026-08-23T12:00:00.000Z",
  damaged: true,
  restorable: true,
};

const sources: DamagedWorldSources = {
  title: "Kaputte Welt",
  versions: [
    { id: "v1", created: "2026-08-20T10:00:00", message: "Vor dem Umzug", kind: "manual" as const },
  ],
  historyAvailable: true,
  local: [{ name: "backup-1.sqlite3", created: "2026-08-21T10:00:00", size: 4096 }],
};

function actions(overrides: Partial<DamagedWorldActions> = {}): DamagedWorldActions {
  return {
    sources: vi.fn().mockResolvedValue(sources),
    restore: vi.fn().mockResolvedValue(undefined),
    purge: vi.fn().mockResolvedValue(undefined),
    requestKey: vi.fn().mockReturnValueOnce("key-1").mockReturnValueOnce("key-2"),
    ...overrides,
  };
}

function renderGate(worlds: WorldInfo[], damagedWorld: DamagedWorldActions) {
  const props: ComponentProps<typeof WorldGate> = {
    worlds,
    theme: "system",
    onTheme: vi.fn(),
    onOpen: vi.fn().mockResolvedValue(undefined),
    onCreate: vi.fn().mockResolvedValue(undefined),
    onDelete: vi.fn().mockResolvedValue(undefined),
    damagedWorld,
  };
  render(
    <I18nProvider>
      <WorldGate {...props} />
    </I18nProvider>,
  );
  return props;
}

describe("A damaged world in the world list (T-439-2)", () => {
  it("is marked and never opened: choosing it offers what it can be restored from", async () => {
    const way = actions();
    const props = renderGate([damaged], way);

    expect(
      screen.getByText(/Beschädigt · Diese Welt lässt sich nicht öffnen\. Du kannst sie/),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /Kaputte Welt – Beschädigt/ }));

    const dialog = await screen.findByRole("dialog", { name: "„Kaputte Welt“ wiederherstellen" });
    expect(props.onOpen).not.toHaveBeenCalled();
    expect(way.sources).toHaveBeenCalledWith("d");
    expect(await within(dialog).findByRole("region", { name: "Versionen" })).toBeVisible();
    expect(
      within(dialog).queryByText("Die Versionen dieser Welt lassen sich nicht lesen."),
    ).toBeNull();
    expect(within(dialog).getByRole("region", { name: "Lokale Sicherungen" })).toBeVisible();
    expect(within(dialog).queryByRole("region", { name: "Backup-Server" })).toBeNull();
  });

  it("restores the chosen state with one key, and the same key again after a failure", async () => {
    const restore = vi
      .fn()
      .mockRejectedValueOnce(new Error("Der Backup-Server ist nicht erreichbar."))
      .mockResolvedValueOnce(undefined);
    const way = actions({ restore });
    renderGate([damaged], way);
    fireEvent.click(screen.getByRole("button", { name: /Kaputte Welt – Beschädigt/ }));
    const dialog = await screen.findByRole("dialog");
    const button = await within(dialog).findByRole("button", {
      name: /Versionen: Vor dem Umzug – Wiederherstellen/,
    });

    fireEvent.click(button);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("nicht erreichbar");
    fireEvent.click(button);

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(restore).toHaveBeenNthCalledWith(1, "d", "version", "v1", "key-1");
    expect(restore).toHaveBeenNthCalledWith(2, "d", "version", "v1", "key-1");
    expect(screen.getByRole("status")).toHaveTextContent(
      "Die Welt ist wiederhergestellt. Die beschädigte Datei ist aufgehoben.",
    );
  });

  it("says when there is nothing to restore from, and that the file is kept", async () => {
    const way = actions({
      sources: vi
        .fn()
        .mockResolvedValue({ title: "", versions: [], historyAvailable: true, local: [] }),
    });
    renderGate([{ ...damaged, title: "", restorable: false }], way);

    expect(screen.getByText(/Die beschädigte Datei bleibt erhalten\./)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /Unbenannte Welt – Beschädigt/ }));
    expect(
      await screen.findByText("Für diese Welt gibt es keinen Stand zum Wiederherstellen."),
    ).toBeVisible();
  });

  it("offers the backup server, and says when it cannot be reached", async () => {
    const way = actions({
      sources: vi.fn().mockResolvedValue({
        ...sources,
        remote: { endpoint: "https://b.test", available: false, snapshots: [] },
      }),
    });
    renderGate([damaged], way);
    fireEvent.click(screen.getByRole("button", { name: /Kaputte Welt – Beschädigt/ }));

    expect(
      await screen.findByText("Melde dich beim Backup-Server an, um seine Stände zu sehen."),
    ).toBeVisible();
  });

  it("does not say there is nothing when the history could not be read", async () => {
    const way = actions({
      sources: vi.fn().mockResolvedValue({
        ...sources,
        versions: [],
        historyAvailable: false,
        local: [],
        remote: { endpoint: "https://b.test", available: false, snapshots: [] },
      }),
    });
    renderGate([damaged], way);
    fireEvent.click(screen.getByRole("button", { name: /Kaputte Welt – Beschädigt/ }));

    expect(
      await screen.findByText("Melde dich beim Backup-Server an, um seine Stände zu sehen."),
    ).toBeVisible();
    expect(
      screen.queryByText("Für diese Welt gibt es keinen Stand zum Wiederherstellen."),
    ).toBeNull();
    // Left out is not "none": the dialog says why no version is listed (T-548).
    expect(screen.getByText("Die Versionen dieser Welt lassen sich nicht lesen.")).toBeVisible();
  });

  it("removes it for good after a held confirmation that names what goes", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const way = actions();
      renderGate([damaged], way);
      fireEvent.click(screen.getByRole("button", { name: "Kaputte Welt – Endgültig löschen…" }));
      const dialog = screen.getByRole("alertdialog");
      expect(dialog).toHaveTextContent(
        "Auch alle Versionen, Sicherungen und die beschädigte Datei",
      );
      expect(way.purge).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("An automatic version of a damaged world in another zone than the server (F-R2-2-1)", () => {
  // The server in UTC stored "Writing backup … 11:04"; the author in Berlin wrote at 12:04.
  const zone = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = "Europe/Berlin";
  });
  afterAll(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  it("is named from its moment, never from the stored server wall clock", async () => {
    const automatic: DamagedWorldSources = {
      ...sources,
      versions: [
        {
          id: "v-auto",
          created: "2026-11-10T11:04:00+00:00",
          message: "Writing backup 2026-11-10 11:04",
          kind: "automatic",
        },
      ],
      local: [],
    };
    renderGate([damaged], actions({ sources: vi.fn().mockResolvedValue(automatic) }));
    fireEvent.click(screen.getByRole("button", { name: /Kaputte Welt – Beschädigt/ }));

    const versions = await screen.findByRole("region", { name: "Versionen" });
    await waitFor(() => expect(versions).toHaveTextContent("Automatische Sicherung"));
    expect(versions).not.toHaveTextContent("Writing backup");
    expect(versions).not.toHaveTextContent("11:04");
    expect(versions).toHaveTextContent("12:04");
  });
});

describe("A version the author named like an automatic one (T-565)", () => {
  it("is shown as typed: the kind decides, never the wording", async () => {
    const typed = "Writing backup 2026-01-01 10:00";
    const named: DamagedWorldSources = {
      ...sources,
      versions: [
        { id: "v-typed", created: "2026-11-10T11:04:00+00:00", message: typed, kind: "manual" },
      ],
      local: [],
    };
    renderGate([damaged], actions({ sources: vi.fn().mockResolvedValue(named) }));
    fireEvent.click(screen.getByRole("button", { name: /Kaputte Welt – Beschädigt/ }));

    const versions = await screen.findByRole("region", { name: "Versionen" });
    await waitFor(() => expect(versions).toHaveTextContent(typed));
    expect(versions).not.toHaveTextContent("Automatische Sicherung");
  });
});

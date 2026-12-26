// The real hook and the real sync dialog together (F-447-8).
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { CloudDialog } from "../../modules/cloud";
import type { Manuscript } from "../../modules/manuscript";
import {
  type CloudSyncStatus,
  NetworkFailure,
  type OutcomeTracking,
  quiltorClient,
  type StoredRevisions,
} from "../../platform";
import { useOutcome } from "./useOutcome";

const lost = new NetworkFailure("connection lost", new TypeError("Failed to fetch"));
const CHANGED = /Hier siehst du noch den alten/;
let own: StoredRevisions;
let stored: StoredRevisions;
let state: CloudSyncStatus["state"];
let tracking: OutcomeTracking;
const replaced = vi.fn();

const status = (): CloudSyncStatus =>
  ({
    configured: true,
    endpoint: "https://abgleich.example.test",
    mode: "manual",
    state,
    localFingerprint: "a".repeat(64),
    baseGeneration: 1,
    remote: { generation: 2, snapshotId: "b".repeat(64) },
    lastSyncedAt: "2026-12-01T09:00:00Z",
  }) as unknown as CloudSyncStatus;

const manuscript: Manuscript = {
  chapters: [{ id: "opening", title: "Anfang", body: "Text alt", note: "" }],
} as unknown as Manuscript;
const flush = async () => undefined;
const clean = { flush, isDirty: () => false };

function Page() {
  const outcome = useOutcome({
    worldId: "world-1",
    unsaved: false,
    saving: () => false,
    saves: { manuscript: clean, figures: clean, storyboards: clean },
    shown: () => ["documents"],
    onConflict: vi.fn(),
    adopt: vi.fn(),
  });
  useEffect(() => {
    tracking = outcome;
  });
  return (
    <CloudDialog
      onDocumentsReplaced={replaced}
      flush={flush}
      manuscript={manuscript}
      onClose={vi.fn()}
      outcome={outcome}
    />
  );
}

beforeEach(() => {
  own = { manuscript: 1, figures: 1, storyboards: 1 };
  stored = { ...own };
  state = "remote-pending";
  replaced.mockReset();
  const {
    documents,
    manuscript: text,
    storyWorld,
    storyboards,
    synchronization,
    backup,
  } = quiltorClient.application;
  vi.spyOn(documents, "storedRevisions").mockImplementation(async () => stored);
  vi.spyOn(text, "revision").mockImplementation(() => own.manuscript);
  vi.spyOn(storyWorld, "revision").mockImplementation(() => own.figures);
  vi.spyOn(storyboards, "revision").mockImplementation(() => own.storyboards);
  vi.spyOn(synchronization, "status").mockImplementation(async () => status());
  vi.spyOn(synchronization, "target").mockResolvedValue({
    ok: true,
    backupUrl: "https://abgleich.example.test",
    source: "world",
    worldUrl: "https://abgleich.example.test",
    operatorUrl: "",
  } as never);
  vi.spyOn(backup, "loginStatus").mockResolvedValue({
    configured: true,
    signedIn: true,
    endpoint: "https://abgleich.example.test",
  } as never);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const button = () => screen.findByRole("button", { name: "Jetzt synchronisieren" });

describe("a sync that worked after one whose answer was lost", () => {
  it("keeps the message: the page still shows the old state", async () => {
    const synchronize = vi.spyOn(quiltorClient.application.synchronization, "synchronize");
    // The server pulled the other device's state; only the answer was lost.
    synchronize.mockImplementationOnce(async () => {
      stored = { manuscript: 2, figures: 2, storyboards: 2 };
      state = "synced";
      throw lost;
    });
    // Nothing is left to do for the second one, so it asks for no reload.
    synchronize.mockImplementation(
      async () => ({ status: status(), reloadRequired: false, warnings: [] }) as never,
    );
    render(
      <I18nProvider>
        <Page />
      </I18nProvider>,
    );
    fireEvent.click(await button());
    expect(await screen.findByText(CHANGED)).toBeVisible();
    await waitFor(async () => expect(await button()).toBeEnabled());
    fireEvent.click(await button());
    await waitFor(() => expect(synchronize).toHaveBeenCalledTimes(2));
    await act(async () => void (await new Promise((done) => setTimeout(done, 50))));
    expect(replaced).not.toHaveBeenCalled();
    expect(own).not.toEqual(stored);
    expect(screen.queryByText(CHANGED)).not.toBeNull();
  });

  it("keeps the message about what a restore left", async () => {
    vi.spyOn(quiltorClient.application.synchronization, "synchronize").mockImplementation(
      async () => ({ status: status(), reloadRequired: false, warnings: [] }) as never,
    );
    state = "local-pending";
    render(
      <I18nProvider>
        <Page />
      </I18nProvider>,
    );
    await button();
    stored = { manuscript: 2, figures: 2, storyboards: 2 };
    act(() => void tracking.failed({ kind: "restore", target: "version:a" }, lost));
    expect(await screen.findByText(CHANGED)).toBeVisible();
    await waitFor(async () => expect(await button()).toBeEnabled());
    fireEvent.click(await button());
    await act(async () => void (await new Promise((done) => setTimeout(done, 50))));
    expect(replaced).not.toHaveBeenCalled();
    expect(screen.queryByText(CHANGED)).not.toBeNull();
  });
});

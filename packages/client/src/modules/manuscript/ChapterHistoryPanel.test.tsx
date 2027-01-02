import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import type { SnapshotChapterRecord } from "../../platform";
import type { SnapshotInfo, VersionDiffProjection } from "../history";
import { ChapterHistoryPanel } from "./ChapterHistoryPanel";

const record = (
  text: string,
  overrides: Partial<SnapshotChapterRecord> = {},
): SnapshotChapterRecord => ({ available: true, exists: true, text, marks: [], ...overrides });

const unchanged: VersionDiffProjection = { changes: [], equalSpans: [], formattingChanges: [] };

describe("ChapterHistoryPanel", () => {
  it("renders version choices without duplicating the selected prose", () => {
    const onRefChange = vi.fn();
    render(
      <I18nProvider>
        <ChapterHistoryPanel
          commits={[{ hash: "abc", shortHash: "abc", date: "2026-01-01", subject: "Version" }]}
          selectedRef="abc"
          selected={record("Früherer Text")}
          previous={record("Noch früher")}
          projection={unchanged}
          state="idle"
          onClose={() => undefined}
          onRefChange={onRefChange}
        />
      </I18nProvider>,
    );

    expect(screen.queryByText("Früherer Text")).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("combobox", { name: "Version" }), {
      target: { value: "abc" },
    });
    expect(onRefChange).toHaveBeenCalledWith("abc");
  });

  it("announces a failed version load", () => {
    render(
      <I18nProvider>
        <ChapterHistoryPanel
          commits={[]}
          selectedRef=""
          selected={null}
          previous={null}
          projection={null}
          state="error"
          onClose={() => undefined}
          onRefChange={() => undefined}
        />
      </I18nProvider>,
    );
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(
      screen.queryByText("Noch keine gespeicherte Version vorhanden."),
    ).not.toBeInTheDocument();
  });

  it("offers another try while no place for the comparison is free (T-692)", () => {
    const onRetry = vi.fn();
    render(
      <I18nProvider>
        <ChapterHistoryPanel
          commits={[]}
          selectedRef=""
          selected={null}
          previous={null}
          projection={null}
          state="busy"
          onClose={() => undefined}
          onRefChange={() => undefined}
          onRetry={onRetry}
        />
      </I18nProvider>,
    );
    expect(screen.getByText(/^Gerade laufen noch andere Vergleiche\./)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("summarizes text and formatting changes in its legend", () => {
    render(
      <I18nProvider>
        <ChapterHistoryPanel
          commits={[{ hash: "new", shortHash: "new", date: "2026-01-02", subject: "Neu" }]}
          selectedRef="new"
          selected={record("Der junge Baum.")}
          previous={record("Der alte Baum.")}
          projection={{
            changes: [
              { kind: "removed", at: 4, text: "alte" },
              { kind: "added", from: 4, to: 9, text: "junge" },
            ],
            equalSpans: [],
            formattingChanges: [
              { kind: "format-added", markKind: "bold", from: 10, to: 14 },
              { kind: "format-removed", markKind: "italic", from: 0, to: 3 },
            ],
          }}
          state="idle"
          onClose={() => undefined}
          onRefChange={() => undefined}
        />
      </I18nProvider>,
    );

    const legend = screen.getByLabelText("Legende der Versionsänderungen");
    expect(legend).toHaveTextContent("Hinzugefügt");
    expect(legend).toHaveTextContent("Entfernt");
    expect(legend).toHaveTextContent("Formatierung hinzugefügt");
    expect(legend).toHaveTextContent("Formatierung entfernt");
    expect(screen.queryByText("Der junge Baum.")).not.toBeInTheDocument();
  });

  it("reports an unavailable predecessor without a false change legend", () => {
    const { container } = render(
      <I18nProvider>
        <ChapterHistoryPanel
          commits={[{ hash: "new", shortHash: "new", date: "2026-01-02", subject: "Neu" }]}
          selectedRef="new"
          selected={record("Nur die ausgewählte Fassung.")}
          previous={record("", { available: false, exists: false })}
          projection={null}
          state="idle"
          onClose={() => undefined}
          onRefChange={() => undefined}
        />
      </I18nProvider>,
    );

    expect(within(container).getByRole("status")).toHaveTextContent("nicht verfügbar");
    expect(container.querySelector(".chapter-version-diff__legend")).toBeNull();
    expect(container).not.toHaveTextContent("Nur die ausgewählte Fassung.");
  });

  it("distinguishes an existing empty chapter from a chapter that did not exist", () => {
    const props = {
      commits: [{ hash: "new", shortHash: "new", date: "2026-01-02", subject: "Neu" }],
      selectedRef: "new",
      previous: record(""),
      projection: unchanged,
      state: "idle" as const,
      onClose: () => undefined,
      onRefChange: () => undefined,
    };
    const existing = render(
      <I18nProvider>
        <ChapterHistoryPanel {...props} selected={record("")} />
      </I18nProvider>,
    );
    expect(
      within(existing.container).getByText("Das Kapitel ist in dieser Version leer."),
    ).toBeVisible();
    existing.unmount();

    const missing = render(
      <I18nProvider>
        <ChapterHistoryPanel {...props} selected={record("", { exists: false })} />
      </I18nProvider>,
    );
    expect(
      within(missing.container).getByText(
        "Dieses Kapitel existierte in dieser Version noch nicht.",
      ),
    ).toBeVisible();
  });

  const renderChoices = (commits: SnapshotInfo[]) =>
    render(
      <I18nProvider>
        <ChapterHistoryPanel
          commits={commits}
          selectedRef={commits[0]?.hash ?? ""}
          selected={record("Text")}
          previous={record("Text")}
          projection={unchanged}
          state="idle"
          onClose={() => undefined}
          onRefChange={() => undefined}
        />
      </I18nProvider>,
    );

  it("is built from the inspector's own header, body and empty state", () => {
    const { container } = renderChoices([
      { hash: "own", shortHash: "own", date: "2026-10-28T12:20:28", subject: "Vor dem Umbau" },
    ]);
    const header = container.querySelector(".side-panel__header");
    expect(header?.querySelector("strong")).toHaveTextContent(/^Frühere Version$/);
    expect(screen.getByRole("button", { name: "Kapitelversionen schließen" })).toHaveAttribute(
      "title",
      "Kapitelversionen schließen",
    );
    const body = container.querySelector(".side-panel__body");
    expect(body).toContainElement(screen.getByRole("combobox", { name: "Version" }));
    expect(body).toHaveTextContent("Änderungen zur direkt vorherigen Version");
    const unchangedNote = screen.getByRole("status");
    expect(unchangedNote).toHaveClass("empty-state-component");
    expect(unchangedNote).toHaveTextContent("Keine Änderungen");
  });

  it("names a server-generated backup in German instead of its stored English name", () => {
    renderChoices([
      {
        hash: "auto",
        shortHash: "auto",
        date: "2026-10-28T12:20:28",
        subject: "Writing backup 2026-10-28 12:20",
        kind: "automatic",
      },
    ]);
    const option = screen.getByRole("option");
    expect(option).toHaveTextContent("Automatische Sicherung, 28.10.2026, 12:20");
    expect(option).not.toHaveTextContent("Writing backup");
  });

  it("shows the date of an author's version in German, not as ISO", () => {
    renderChoices([
      { hash: "own", shortHash: "own", date: "2026-10-28T12:20:28", subject: "Vor dem Umbau" },
    ]);
    const option = screen.getByRole("option");
    expect(option).toHaveTextContent("28.10.2026, 12:20 · Vor dem Umbau");
    expect(option).not.toHaveTextContent("2026-10-28T");
  });

  it("offers the full name of the chosen version where the field cuts it off", () => {
    renderChoices([
      {
        hash: "own",
        shortHash: "own",
        date: "2026-10-28T12:20:28",
        subject: "Der lange Abend, an dem die Fähre nicht kam",
      },
    ]);
    const field = screen.getByRole("combobox", { name: "Version" });
    expect(field).toHaveAttribute(
      "title",
      "28.10.2026, 12:20 · Der lange Abend, an dem die Fähre nicht kam",
    );
    // A tooltip needs a pointer; the name is also written out below the field.
    const described = (field.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id))
      .find((element) => element?.textContent?.includes("Fähre"));
    expect(described).toHaveTextContent(
      "28.10.2026, 12:20 · Der lange Abend, an dem die Fähre nicht kam",
    );
    expect(described).toBeVisible();
  });
});

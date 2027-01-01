import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { ApplicationGatewayError, quiltorClient, RestoreKeys } from "../../platform";
import { VersionsPanel } from "./VersionsPanel";

const chapterDiff = [
  "diff --git a/manuscripts/01 - Anfang.md b/manuscripts/01 - Anfang.md",
  "index 1111111..2222222 100644",
  "--- a/manuscripts/01 - Anfang.md",
  "+++ b/manuscripts/01 - Anfang.md",
  "@@ -1 +1 @@",
  "-Alt",
  "+Neu",
].join("\n");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderDialog({
  diff = "",
  subject = "Kapitel überarbeitet",
  flush = () => Promise.resolve(),
}: {
  diff?: string;
  subject?: string;
  flush?: () => Promise<void>;
} = {}) {
  const log = vi.spyOn(quiltorClient.application.history, "log").mockResolvedValue({
    ok: true,
    commits: [
      {
        hash: "commit-1",
        shortHash: "abc1234",
        date: "2026-08-23T10:00:00",
        subject,
      },
    ],
  });
  const loadDiff = vi.spyOn(quiltorClient.application.history, "diff").mockResolvedValue({
    ok: true,
    diff,
    newFiles: [],
    mode: "word",
  });

  return {
    loadDiff,
    log,
    ...render(
      <I18nProvider>
        <VersionsPanel
          flush={flush}
          onDocumentsReplaced={vi.fn()}
          restoreKeys={new RestoreKeys()}
        />
      </I18nProvider>,
    ),
  };
}

describe("VersionsPanel", () => {
  it("explains at the top what a version is", () => {
    renderDialog();
    const intro = screen.getByText(
      "Eine Version hältst du selbst fest, mit einer kurzen Notiz. Beim Schreiben legt Quiltor außerdem selbst Versionen an. Ältere davon werden nach und nach weniger, bei Welten mit großen Kartenbildern früher; von dir festgehaltene bleiben immer. Du kannst jede Version vergleichen oder wiederherstellen.",
    );
    expect(intro).toBeVisible();
    expect(intro).toHaveClass("muted");
  });
  it("says why automatic versions are paused, and nothing while they are not (T-233)", async () => {
    const note = "Automatische Versionen pausieren: Der Datenträger ist fast voll.";
    const first = renderDialog();
    await screen.findByRole("button", { name: /abc1234/ });
    expect(screen.queryByText(note)).not.toBeInTheDocument();
    first.log.mockResolvedValue({ ok: true, commits: [], automaticStopped: "disk" });
    first.unmount();
    render(
      <I18nProvider>
        <VersionsPanel
          flush={() => Promise.resolve()}
          onDocumentsReplaced={vi.fn()}
          restoreKeys={new RestoreKeys()}
        />
      </I18nProvider>,
    );
    expect(await screen.findByText(note)).toBeVisible();
  });
  it("shortens a long version name with an ellipsis, keeps the full name as title and in the text", async () => {
    const subject = "Sehr lange Notiz ".repeat(12).trim();
    renderDialog({ subject });
    const states = screen.getByRole("navigation", { name: "Stände" });
    const name = await within(states).findByText(new RegExp(`${subject}$`));
    expect(name).toHaveClass("history-state-name");
    expect(name).toHaveAttribute("title", name.textContent ?? "");
    expect(name.textContent).toContain(subject);
  });
  it("shows a failed flush without reading an outdated history or diff", async () => {
    const { log, loadDiff } = renderDialog({
      flush: vi.fn().mockRejectedValue(new Error("Draft could not be saved")),
    });
    expect(await screen.findByText("Draft could not be saved")).toBeVisible();
    expect(log).not.toHaveBeenCalled();
    expect(loadDiff).not.toHaveBeenCalled();
  });
  it("says so when texts too long for words come back compared by line (T-692)", async () => {
    const { loadDiff } = renderDialog();
    loadDiff.mockResolvedValue({ ok: true, diff: chapterDiff, newFiles: [], mode: "line" });
    const note = /^Für einen wortweisen Vergleich sind die Texte zu lang\./;
    expect(await screen.findByText(note)).toBeVisible();
    expect(screen.getByText("+1 / -1 Zeilen")).toBeVisible();

    // Asked for by line there is nothing to explain.
    fireEvent.click(screen.getByRole("button", { name: "Wortweise" }));
    expect(await screen.findByText("+1 / -1 Zeilen")).toBeVisible();
    expect(screen.queryByText(note)).not.toBeInTheDocument();
  });

  it("does not speak of lines where nothing could be compared (T-692)", async () => {
    const path = "manuscripts/01 - Anfang.md";
    const { loadDiff } = renderDialog();
    loadDiff.mockResolvedValue({
      ok: true,
      diff: `diff --git a/${path} b/${path}\nFiles a/${path} and b/${path} are too large to compare`,
      newFiles: [],
      mode: "line",
    });
    expect(
      await screen.findByText("Geändert. Diese Version ist zu groß für einen Vergleich."),
    ).toBeVisible();
    expect(screen.queryByText(/zeilenweise/)).not.toBeInTheDocument();
  });

  it("marks and counts line ends that came or went (T-692)", async () => {
    const path = "manuscripts/01 - Anfang.md";
    const lines = ["Eins.[-¶-]", "", "[-¶-]", "", "{+ +}Zwei.{+ Drei.¶+}", "", "Vier¶"];
    renderDialog({ diff: [`diff --git a/${path} b/${path}`, "@@", ...lines].join("\n") });
    expect(await screen.findByText("+1 / -0 Wörter, +1 / -2 Umbrüche")).toBeVisible();
    const marks = (tag: string) =>
      [...document.querySelectorAll(`.diff-content ${tag}`)].map((mark) => mark.textContent);
    expect(marks("del")).toEqual(["¶", "¶"]);
    expect(marks("ins")).toEqual([" ", " Drei.¶"]);
  });

  it.each(["\u2028", "\u2029", "\r"])("marks and counts words around %j (T-692)", async (sign) => {
    const path = "manuscripts/01 - Anfang.md";
    const line = `[-Eins${sign}zwei-]{+Drei${sign}vier fünf+} sechs`;
    renderDialog({ diff: [`diff --git a/${path} b/${path}`, "@@", line].join("\n") });
    expect(await screen.findByText("+3 / -2 Wörter")).toBeVisible();
    expect(document.querySelector(".diff-content del")?.textContent).toBe(`Eins${sign}zwei`);
    expect(document.querySelector(".diff-content ins")?.textContent).toBe(`Drei${sign}vier fünf`);
  });

  it("says so when what did not change may stand there as changed (T-692)", async () => {
    const { loadDiff } = renderDialog();
    loadDiff.mockResolvedValue({
      ok: true,
      diff: chapterDiff,
      newFiles: [],
      mode: "line",
      rough: true,
    });
    expect(
      await screen.findByText(
        /an zu vielen Stellen .* Auch Unverändertes kann als geändert erscheinen\.$/,
      ),
    ).toBeVisible();
  });

  it("names a version that is too large to compare (T-692)", async () => {
    const path = "manuscripts/01 - Anfang.md";
    renderDialog({
      diff: `diff --git a/${path} b/${path}\nFiles a/${path} and b/${path} are too large to compare`,
    });
    expect(
      await screen.findByText("Geändert. Diese Version ist zu groß für einen Vergleich."),
    ).toBeVisible();
    expect(screen.queryByText(/^\+0/)).not.toBeInTheDocument();
  });

  it("shows and counts changed lines that begin like a file header (T-692)", async () => {
    const { loadDiff } = renderDialog();
    const lines = ["--- Ende", "+++ Anfang", "-index der Orte", "+Binary files", " index bleibt"];
    loadDiff.mockResolvedValue({
      ok: true,
      diff: [...chapterDiff.split("\n").slice(0, 5), ...lines].join("\n"),
      newFiles: [],
      mode: "line",
    });
    expect(await screen.findByText("+2 / -2 Zeilen")).toBeVisible();
    const shown = document.querySelectorAll(".diff-content > div");
    expect([...shown].map((line) => line.textContent)).toEqual(lines);
  });

  it("takes a dash at the start of a line for a removal only by line (T-692)", async () => {
    const path = "manuscripts/01 - Anfang.md";
    renderDialog({ diff: `diff --git a/${path} b/${path}\n@@\n- Ja?\n- {+Nein.+}` });
    expect(await screen.findByText("+1 / -0 Wörter")).toBeVisible();
    expect(document.querySelector(".diff-del")).toBeNull();
  });

  it("offers another try while no place for the comparison is free (T-692)", async () => {
    const { loadDiff } = renderDialog({ diff: chapterDiff });
    loadDiff.mockRejectedValueOnce(
      new ApplicationGatewayError(
        "Gerade laufen noch andere Vergleiche.",
        "history.comparison_busy",
      ),
    );
    expect(await screen.findByText("Gerade laufen noch andere Vergleiche.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    expect(await screen.findByRole("button", { name: /Anfang/ })).toBeVisible();
    expect(loadDiff).toHaveBeenCalledTimes(2);
  });

  it("gives up a comparison nobody waits for any more (T-692)", async () => {
    const { loadDiff } = renderDialog({ diff: chapterDiff });
    await screen.findByRole("button", { name: /Anfang/ });
    const signal = loadDiff.mock.calls[0][3] as AbortSignal;
    expect(signal.aborted).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Wortweise" }));
    expect(signal.aborted).toBe(true);
  });

  it("selects history states and keeps comparison toggles semantic", async () => {
    const { loadDiff } = renderDialog();
    const states = screen.getByRole("navigation", { name: "Stände" });
    const workingState = within(states).getByRole("button", {
      name: /Aktueller Stand.*Änderungen seit der letzten Version/,
    });
    const commit = await within(states).findByRole("button", {
      name: /23\.08\.2026, 10:00 · Kapitel überarbeitet.*abc1234/,
    });

    expect(workingState).toHaveAttribute("aria-pressed", "true");
    expect(commit).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(commit);
    expect(commit).toHaveAttribute("aria-pressed", "true");
    expect(workingState).toHaveAttribute("aria-pressed", "false");
    await waitFor(() =>
      expect(loadDiff).toHaveBeenCalledWith("commit-1", true, false, expect.any(AbortSignal)),
    );

    const wordMode = screen.getByRole("button", { name: "Wortweise" });
    expect(wordMode).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(wordMode);
    const lineMode = screen.getByRole("button", { name: "Zeilenweise" });
    expect(lineMode).toHaveAttribute("aria-pressed", "false");
    await waitFor(() =>
      expect(loadDiff).toHaveBeenCalledWith("commit-1", false, false, expect.any(AbortSignal)),
    );

    const textOnly = screen.getByRole("button", { name: "Nur Text" });
    expect(textOnly).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(textOnly);
    const allFiles = screen.getByRole("button", { name: "Alle Dateien" });
    expect(allFiles).toHaveAttribute("aria-pressed", "true");
    await waitFor(() =>
      expect(loadDiff).toHaveBeenCalledWith("commit-1", false, true, expect.any(AbortSignal)),
    );
  });

  it("expands and collapses a diff segment", async () => {
    renderDialog({ diff: chapterDiff });

    const summary = await screen.findByRole("button", { name: /Anfang/ });
    await waitFor(() => expect(summary).toHaveAttribute("aria-expanded", "true"));
    expect(screen.getByRole("heading", { name: "Kapitel · Anfang" })).toBeVisible();

    fireEvent.click(summary);
    expect(summary).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("heading", { name: "Kapitel · Anfang" })).not.toBeInTheDocument();

    fireEvent.click(summary);
    expect(summary).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("heading", { name: "Kapitel · Anfang" })).toBeVisible();
  });

  it("drops the previous diff while the next comparison loads", async () => {
    const { loadDiff } = renderDialog({ diff: chapterDiff });
    await screen.findByRole("button", { name: /Anfang/ });

    let finish!: (
      value: Awaited<ReturnType<typeof quiltorClient.application.history.diff>>,
    ) => void;
    loadDiff.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Wortweise" }));
    await waitFor(() =>
      expect(loadDiff).toHaveBeenLastCalledWith("WORK", false, false, expect.any(AbortSignal)),
    );
    expect(screen.queryByRole("button", { name: /Anfang/ })).not.toBeInTheDocument();

    await act(async () => finish({ ok: true, diff: chapterDiff, newFiles: [], mode: "line" }));
    expect(await screen.findByRole("button", { name: /Anfang/ })).toBeVisible();
  });

  it("shows the comparison asked for last, also when an earlier one answers after it", async () => {
    const { loadDiff } = renderDialog({ diff: chapterDiff });
    await screen.findByRole("button", { name: /Anfang/ });

    let finish!: (
      value: Awaited<ReturnType<typeof quiltorClient.application.history.diff>>,
    ) => void;
    loadDiff.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Wortweise" }));
    fireEvent.click(screen.getByRole("button", { name: "Zeilenweise" }));
    await waitFor(() =>
      expect(loadDiff).toHaveBeenLastCalledWith("WORK", true, false, expect.any(AbortSignal)),
    );
    expect(await screen.findByRole("button", { name: /Anfang/ })).toBeVisible();

    await act(async () => finish({ ok: true, diff: "", newFiles: [], mode: "line" }));
    expect(screen.getByRole("button", { name: /Anfang/ })).toBeVisible();
  });

  it("keeps the comparison asked for last when an earlier one fails after it", async () => {
    const { loadDiff } = renderDialog({ diff: chapterDiff });
    await screen.findByRole("button", { name: /Anfang/ });

    let fail!: (reason: Error) => void;
    loadDiff.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Wortweise" }));
    fireEvent.click(screen.getByRole("button", { name: "Zeilenweise" }));
    expect(await screen.findByRole("button", { name: /Anfang/ })).toBeVisible();

    await act(async () => fail(new Error("zu spät")));
    expect(screen.getByRole("button", { name: /Anfang/ })).toBeVisible();
  });

  it("expands the segments of every newly loaded diff again", async () => {
    renderDialog({ diff: chapterDiff });
    const summary = await screen.findByRole("button", { name: /Anfang/ });
    await waitFor(() => expect(summary).toHaveAttribute("aria-expanded", "true"));
    fireEvent.click(summary);
    expect(summary).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(screen.getByRole("button", { name: "Wortweise" }));
    const reloaded = await screen.findByRole("button", { name: /Anfang/ });
    await waitFor(() => expect(reloaded).toHaveAttribute("aria-expanded", "true"));
  });
});

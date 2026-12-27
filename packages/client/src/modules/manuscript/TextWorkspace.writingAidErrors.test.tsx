import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApplicationGatewayError, type WritingAssistanceStatus } from "../../platform";
import { TextWorkspace } from "./TextWorkspace";
import {
  figures,
  historyApi,
  manuscript,
  renderWritingAid,
  requireValue,
  TestProviders,
  writingAssistanceApi,
} from "./TextWorkspace.testSupport";

afterEach(() => {
  vi.restoreAllMocks();
});

const grammar = {
  supported: true,
  unsupportedReason: "",
  available: true,
  installed: true,
  running: false,
  version: "6.6",
  javaVersion: 21,
  javaRequired: 17,
  externalConfigured: false,
  externalEnabled: false,
  download: { url: "", checksum: "", license: "LGPL" },
};

function status(overrides: Partial<WritingAssistanceStatus> = {}): WritingAssistanceStatus {
  return {
    ok: true,
    installed: true,
    coverage: "full",
    stale: false,
    version: "test",
    grammar,
    ...overrides,
  };
}

function renderAid() {
  const view = renderWritingAid({
    manuscript,
    figures,
    onChange: vi.fn(),
    focus: false,
    onFocus: vi.fn(),
    inspectorOpen: true,
  });
  return within(view.container);
}

async function lookUp(rendered: ReturnType<typeof renderAid>, word: string) {
  await waitFor(() => expect(writingAssistanceApi.status).toHaveBeenCalled());
  const field = await rendered.findByLabelText("Suchbegriff");
  fireEvent.change(field, { target: { value: word } });
  fireEvent.submit(requireValue(field.closest("form"), "Lookup form missing"));
}

function failure(code: string, params: Record<string, unknown> = {}) {
  return new ApplicationGatewayError("server text", code, { params });
}

describe("TextWorkspace writing aid failures", () => {
  it("says only the basic vocabulary is installed next to an empty result", async () => {
    vi.spyOn(writingAssistanceApi, "status").mockResolvedValue(status({ coverage: "core" }));
    vi.spyOn(writingAssistanceApi, "lookup").mockResolvedValue({
      ok: true,
      query: "Baum",
      locale: "de-DE",
      mode: "dictionary",
      version: "test",
      results: [],
    });
    const rendered = renderAid();
    await lookUp(rendered, "Baum");
    await rendered.findByText("Keine Ergebnisse gefunden.");
    expect(rendered.getByText("Nur Grundwortschatz installiert")).toBeTruthy();
  });

  it("does not claim a basic vocabulary once the full data is installed", async () => {
    vi.spyOn(writingAssistanceApi, "status").mockResolvedValue(status({ coverage: "full" }));
    vi.spyOn(writingAssistanceApi, "lookup").mockResolvedValue({
      ok: true,
      query: "Baum",
      locale: "de-DE",
      mode: "dictionary",
      version: "test",
      results: [],
    });
    const rendered = renderAid();
    await lookUp(rendered, "Baum");
    await rendered.findByText("Keine Ergebnisse gefunden.");
    expect(rendered.queryByText("Nur Grundwortschatz installiert")).toBeNull();
  });

  it("names the cause of a failed lookup instead of a generic sentence", async () => {
    vi.spyOn(writingAssistanceApi, "status").mockResolvedValue(status());
    vi.spyOn(writingAssistanceApi, "lookup").mockRejectedValue(
      failure("writing_assistance.not_installed"),
    );
    const rendered = renderAid();
    await lookUp(rendered, "Baum");
    await rendered.findByText("Sprachdaten sind nicht installiert.");
    expect(rendered.queryByText("Die Anfrage konnte nicht ausgeführt werden.")).toBeNull();
  });

  it("names the cause of a failed grammar check", async () => {
    vi.spyOn(writingAssistanceApi, "status").mockResolvedValue(status());
    vi.spyOn(writingAssistanceApi, "checkGrammar").mockRejectedValue(
      failure("writing_assistance.grammar_start_failed"),
    );
    const rendered = renderAid();
    await waitFor(() => expect(writingAssistanceApi.status).toHaveBeenCalled());
    fireEvent.click(await rendered.findByRole("tab", { name: "Grammatik" }));
    fireEvent.click(rendered.getByRole("button", { name: "Text prüfen" }));
    await rendered.findByText("LanguageTool ist installiert, ließ sich aber nicht starten.");
    expect(rendered.queryByText("Die Grammatikprüfung konnte nicht ausgeführt werden.")).toBeNull();
  });

  it("offers to retry when the status cannot be loaded", async () => {
    const statusCall = vi
      .spyOn(writingAssistanceApi, "status")
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValue(status());
    const rendered = renderAid();
    await rendered.findByText("Der Zustand der Schreibhilfe konnte nicht geladen werden.");
    expect(rendered.queryByRole("button", { name: "Sprachdaten installieren" })).toBeNull();

    fireEvent.click(rendered.getByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(statusCall).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(
        rendered.queryByText("Der Zustand der Schreibhilfe konnte nicht geladen werden."),
      ).toBeNull(),
    );
    expect(rendered.getByLabelText("Suchbegriff")).toBeTruthy();
  });

  it("still finds the author's own words when the status cannot be loaded", async () => {
    vi.spyOn(writingAssistanceApi, "status").mockRejectedValue(new TypeError("Failed to fetch"));
    const view = renderWritingAid({
      manuscript: { ...manuscript, styleWords: ["welt"] },
      figures,
      onChange: vi.fn(),
      focus: false,
      onFocus: vi.fn(),
      inspectorOpen: true,
    });
    const rendered = within(view.container);
    await rendered.findByText("Der Zustand der Schreibhilfe konnte nicht geladen werden.");
    fireEvent.click(rendered.getByRole("tab", { name: "Stil" }));
    expect(rendered.getByRole("button", { name: "Erneut versuchen" })).toBeTruthy();
    expect(rendered.getByRole("button", { name: "Welt" })).toBeTruthy();
    fireEvent.click(rendered.getByRole("tab", { name: "Grammatik" }));
    expect(rendered.queryByRole("button", { name: "Text prüfen" })).toBeNull();
  });

  it("keeps the text free on a small screen, however often a marked place is tapped", async () => {
    vi.spyOn(writingAssistanceApi, "status").mockRejectedValue(new TypeError("Failed to fetch"));
    function SmallScreen() {
      const [open, setOpen] = useState(true);
      return (
        <TextWorkspace
          manuscript={{ ...manuscript, styleWords: ["welt"] }}
          figures={figures}
          onChange={vi.fn()}
          focus={false}
          onFocus={vi.fn()}
          viewportMode="compact"
          inspectorOpen={open}
          onInspectorOpen={setOpen}
        />
      );
    }
    render(<SmallScreen />, { wrapper: TestProviders });
    fireEvent.click(await screen.findByRole("radio", { name: "Schreibhilfe" }));
    fireEvent.click(screen.getByRole("tab", { name: "Stil" }));
    fireEvent.click(screen.getByRole("button", { name: "Welt" }));
    // The message can be read before the author goes to the text.
    expect(screen.getByText(/^Steht auf deiner Liste/)).toBeTruthy();
    // "Kapitel" takes the marks of the writing aid along, also on a small screen.
    fireEvent.click(screen.getByRole("radio", { name: "Kapitel" }));
    await waitFor(() => expect(document.querySelector(".writing-issue")).toBeNull());
    fireEvent.click(screen.getByRole("radio", { name: "Schreibhilfe" }));
    await waitFor(() => expect(document.querySelector(".writing-issue")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Im Text zeigen" }));
    await waitFor(() => expect(screen.queryByRole("tab", { name: "Stil" })).toBeNull());

    const mark = () => requireValue(document.querySelector(".writing-issue"), "Mark missing");
    fireEvent.click(mark());
    fireEvent.click(mark());
    expect(screen.queryByRole("tab", { name: "Stil" })).toBeNull();
  });

  it("shows the grammar marks again once the writing aid is left on the style section", async () => {
    vi.spyOn(writingAssistanceApi, "status").mockResolvedValue({
      ok: true,
      installed: false,
      stale: false,
      version: "test",
      grammar: {
        supported: true,
        unsupportedReason: "",
        available: true,
        installed: true,
        running: false,
        version: "6.6",
        javaVersion: 17,
        javaRequired: 17,
        externalConfigured: false,
        externalEnabled: false,
        download: { url: "", checksum: "", license: "LGPL" },
      },
    });
    vi.spyOn(writingAssistanceApi, "checkGrammar").mockResolvedValue({
      ok: true,
      locale: "de-DE",
      issues: [
        {
          id: "i1",
          from: 0,
          to: 5,
          ruleId: "SPELL",
          category: "Rechtschreibung",
          message: "Möglicher Fehler",
          replacements: ["Hallo"],
        },
      ],
    });
    renderWritingAid({
      manuscript: { ...manuscript, grammarMode: "automatic", styleWords: ["welt"] },
      figures,
      onChange: vi.fn(),
      focus: false,
      onFocus: vi.fn(),
      inspectorOpen: true,
    });
    const marks = () =>
      Array.from(document.querySelectorAll(".writing-issue"), (mark) => mark.textContent);
    // The automatic check waits for a pause in the typing.
    await waitFor(() => expect(marks()).toEqual(["Hallo"]), { timeout: 3000 });
    fireEvent.click(screen.getByRole("tab", { name: "Stil" }));
    await waitFor(() => expect(marks()).toEqual(["Welt"]));

    fireEvent.click(screen.getByRole("radio", { name: "Kapitel" }));

    await waitFor(() => expect(marks()).toEqual(["Hallo"]));
  });

  it("keeps the grammar marks on a small screen after a style section that found nothing", async () => {
    vi.spyOn(writingAssistanceApi, "status").mockResolvedValue({
      ok: true,
      installed: false,
      stale: false,
      version: "test",
      grammar: {
        supported: true,
        unsupportedReason: "",
        available: true,
        installed: true,
        running: false,
        version: "6.6",
        javaVersion: 17,
        javaRequired: 17,
        externalConfigured: false,
        externalEnabled: false,
        download: { url: "", checksum: "", license: "LGPL" },
      },
    });
    vi.spyOn(writingAssistanceApi, "checkGrammar").mockResolvedValue({
      ok: true,
      locale: "de-DE",
      issues: [
        {
          id: "i1",
          from: 0,
          to: 5,
          ruleId: "SPELL",
          category: "Rechtschreibung",
          message: "Möglicher Fehler",
          replacements: ["Hallo"],
        },
      ],
    });
    function SmallScreen() {
      const [open, setOpen] = useState(true);
      return (
        <TextWorkspace
          manuscript={{ ...manuscript, grammarMode: "automatic" }}
          figures={figures}
          onChange={vi.fn()}
          focus={false}
          onFocus={vi.fn()}
          viewportMode="compact"
          inspectorOpen={open}
          onInspectorOpen={setOpen}
        />
      );
    }
    render(<SmallScreen />, { wrapper: TestProviders });
    fireEvent.click(await screen.findByRole("radio", { name: "Schreibhilfe" }));
    const marks = () =>
      Array.from(document.querySelectorAll(".writing-issue"), (mark) => mark.textContent);
    // The automatic check waits for a pause in the typing.
    await waitFor(() => expect(marks()).toEqual(["Hallo"]), { timeout: 3000 });
    fireEvent.click(screen.getByRole("tab", { name: "Stil" }));
    fireEvent.click(screen.getByRole("button", { name: "Details schließen" }));

    await waitFor(() => expect(screen.queryByRole("tab", { name: "Stil" })).toBeNull());
    expect(marks()).toEqual(["Hallo"]);
  });

  it("takes the style marks away with the column they belong to", async () => {
    vi.spyOn(writingAssistanceApi, "status").mockRejectedValue(new TypeError("Failed to fetch"));
    const view = renderWritingAid({
      manuscript: { ...manuscript, styleWords: ["welt"] },
      figures,
      onChange: vi.fn(),
      focus: false,
      onFocus: vi.fn(),
      viewportMode: "wide",
      inspectorOpen: true,
    });
    const rendered = within(view.container);
    fireEvent.click(rendered.getByRole("tab", { name: "Stil" }));
    expect(view.container.querySelectorAll(".writing-issue")).toHaveLength(1);
    fireEvent.click(rendered.getByRole("radio", { name: "Kapitel" }));
    expect(view.container.querySelectorAll(".writing-issue")).toHaveLength(0);
  });

  it.each([
    ["a closed column", { inspectorOpen: false, focus: false }],
    ["focus mode", { inspectorOpen: true, focus: true }],
  ])("takes the style marks away in %s", async (_name, away) => {
    vi.spyOn(writingAssistanceApi, "status").mockRejectedValue(new TypeError("Failed to fetch"));
    let change: (next: typeof away) => void = () => {};
    function Wide() {
      const [shown, setShown] = useState({ inspectorOpen: true, focus: false });
      change = setShown;
      return (
        <TextWorkspace
          manuscript={{ ...manuscript, styleWords: ["welt"] }}
          figures={figures}
          onChange={vi.fn()}
          focus={shown.focus}
          onFocus={vi.fn()}
          viewportMode="wide"
          inspectorOpen={shown.inspectorOpen}
          onInspectorOpen={vi.fn()}
        />
      );
    }
    render(<Wide />, { wrapper: TestProviders });
    fireEvent.click(await screen.findByRole("radio", { name: "Schreibhilfe" }));
    fireEvent.click(screen.getByRole("tab", { name: "Stil" }));
    expect(document.querySelectorAll(".writing-issue")).toHaveLength(1);

    act(() => change(away));

    await waitFor(() => expect(document.querySelectorAll(".writing-issue")).toHaveLength(0));
  });

  it("leaves the focus where it is when a finding is pressed in the list", async () => {
    vi.spyOn(writingAssistanceApi, "status").mockRejectedValue(new TypeError("Failed to fetch"));
    const view = renderWritingAid({
      manuscript: { ...manuscript, styleWords: ["welt"] },
      figures,
      onChange: vi.fn(),
      focus: false,
      onFocus: vi.fn(),
      viewportMode: "wide",
      inspectorOpen: true,
    });
    const rendered = within(view.container);
    fireEvent.click(rendered.getByRole("tab", { name: "Stil" }));
    const row = rendered.getByRole("button", { name: "Welt" });
    row.focus();

    fireEvent.click(row);
    // The place is shown in the next frame.
    await act(() => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))));

    expect(document.activeElement).not.toBe(rendered.getByLabelText("Kapiteltext"));
    expect(document.activeElement).toBe(row);
  });

  it("does not lead from a finding into an old version", async () => {
    vi.spyOn(writingAssistanceApi, "status").mockRejectedValue(new TypeError("Failed to fetch"));
    vi.spyOn(historyApi, "log").mockResolvedValue({ ok: true, commits: [] });
    const view = renderWritingAid({
      manuscript: { ...manuscript, styleWords: ["welt"] },
      figures,
      onChange: vi.fn(),
      focus: false,
      onFocus: vi.fn(),
      viewportMode: "wide",
      inspectorOpen: true,
    });
    const rendered = within(view.container);
    fireEvent.click(rendered.getByRole("tab", { name: "Stil" }));
    fireEvent.click(rendered.getByRole("button", { name: "Welt" }));
    expect(rendered.getByRole("button", { name: "Im Text zeigen" })).toBeTruthy();
    const context = within(rendered.getByRole("toolbar", { name: "Manuskript" }));
    fireEvent.click(context.getByRole("button", { name: "Weitere Aktionen" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Versionen" }));
    await waitFor(() => expect(historyApi.log).toHaveBeenCalled());
    // The finding can still be read.
    expect(rendered.getByText(/^Steht auf deiner Liste/)).toBeTruthy();
    expect(rendered.queryByRole("button", { name: "Im Text zeigen" })).toBeNull();
  });

  it("says Java is missing instead of offering a LanguageTool install that cannot work", async () => {
    vi.spyOn(writingAssistanceApi, "status").mockResolvedValue(
      status({
        grammar: { ...grammar, available: false, installed: false, javaVersion: null },
      }),
    );
    const rendered = renderAid();
    await waitFor(() => expect(writingAssistanceApi.status).toHaveBeenCalled());
    fireEvent.click(await rendered.findByRole("tab", { name: "Grammatik" }));
    await rendered.findByText("Für die lokale Grammatikprüfung wird Java 17 oder neuer benötigt.");
    expect(rendered.queryByRole("button", { name: "LanguageTool lokal installieren" })).toBeNull();
  });

  it("still offers the install when Java is present", async () => {
    vi.spyOn(writingAssistanceApi, "status").mockResolvedValue(
      status({ grammar: { ...grammar, available: false, installed: false, javaVersion: 21 } }),
    );
    const rendered = renderAid();
    await waitFor(() => expect(writingAssistanceApi.status).toHaveBeenCalled());
    fireEvent.click(await rendered.findByRole("tab", { name: "Grammatik" }));
    await rendered.findByRole("button", { name: "LanguageTool lokal installieren" });
  });
  it("checks through an enabled external server without Java or an install button", async () => {
    vi.spyOn(writingAssistanceApi, "status").mockResolvedValue(
      status({
        grammar: {
          ...grammar,
          available: true,
          installed: false,
          javaVersion: null,
          externalConfigured: true,
          externalEnabled: true,
        },
      }),
    );
    const check = vi
      .spyOn(writingAssistanceApi, "checkGrammar")
      .mockResolvedValue({ ok: true, locale: "de-DE", issues: [] });
    const rendered = renderAid();
    await waitFor(() => expect(writingAssistanceApi.status).toHaveBeenCalled());
    fireEvent.click(await rendered.findByRole("tab", { name: "Grammatik" }));
    fireEvent.click(rendered.getByRole("button", { name: "Text prüfen" }));
    await waitFor(() => expect(check).toHaveBeenCalled());
    expect(rendered.queryByRole("button", { name: "LanguageTool lokal installieren" })).toBeNull();
    expect(rendered.queryByText(/Java 17/)).toBeNull();
  });

  it("says a configured external server is not enabled instead of asking for Java", async () => {
    vi.spyOn(writingAssistanceApi, "status").mockResolvedValue(
      status({
        grammar: {
          ...grammar,
          available: false,
          installed: false,
          javaVersion: null,
          externalConfigured: true,
          externalEnabled: false,
        },
      }),
    );
    const rendered = renderAid();
    await waitFor(() => expect(writingAssistanceApi.status).toHaveBeenCalled());
    fireEvent.click(await rendered.findByRole("tab", { name: "Grammatik" }));
    await rendered.findByText(
      "Ein externer Grammatikdienst ist eingetragen, aber nicht freigegeben.",
    );
    expect(rendered.queryByRole("button", { name: "LanguageTool lokal installieren" })).toBeNull();
    expect(rendered.queryByText(/Java 17/)).toBeNull();
  });

  it("offers no local install when an external server is configured but not enabled, even with Java", async () => {
    // Java present and the JAR missing would otherwise show the install
    // button; an install is pointless while check() goes to the external URL.
    vi.spyOn(writingAssistanceApi, "status").mockResolvedValue(
      status({
        grammar: {
          ...grammar,
          available: false,
          installed: false,
          javaVersion: 17,
          externalConfigured: true,
          externalEnabled: false,
        },
      }),
    );
    const rendered = renderAid();
    await waitFor(() => expect(writingAssistanceApi.status).toHaveBeenCalled());
    fireEvent.click(await rendered.findByRole("tab", { name: "Grammatik" }));
    await rendered.findByText(
      "Ein externer Grammatikdienst ist eingetragen, aber nicht freigegeben.",
    );
    expect(rendered.queryByRole("button", { name: "LanguageTool lokal installieren" })).toBeNull();
  });
});

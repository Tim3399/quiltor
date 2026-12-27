import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { uiLocaleStorageKey } from "../../i18n";
import { TextWorkspace } from "./TextWorkspace";
import {
  figures,
  manuscript,
  renderWritingAid,
  requireValue,
  TestProviders,
  writingAssistanceApi,
} from "./TextWorkspace.testSupport";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem(uiLocaleStorageKey);
});

describe("TextWorkspace writing aid", () => {
  it.each([
    {
      locale: "de",
      sectionLabel: "Bereich der Schreibhilfe",
      sectionTabs: ["Nachschlagen", "Grammatik", "Stil", "Einfügen"],
      lookupLabel: "Nachschlagewerk",
      lookupTabs: ["Wörterbuch", "Synonyme", "Übersetzen"],
    },
    {
      locale: "en",
      sectionLabel: "Writing aid section",
      sectionTabs: ["Look up", "Grammar", "Style", "Insert"],
      lookupLabel: "Reference",
      lookupTabs: ["Dictionary", "Synonyms", "Translate"],
    },
  ] as const)("keeps every $locale tab label intact inside its own scroller", (labels) => {
    localStorage.setItem(uiLocaleStorageKey, labels.locale);
    const view = renderWritingAid({
      manuscript,
      figures,
      onChange: vi.fn(),
      focus: false,
      onFocus: vi.fn(),
      inspectorOpen: true,
    });
    const rendered = within(view.container);
    const sectionList = rendered.getByRole("tablist", { name: labels.sectionLabel });
    const lookupList = rendered.getByRole("tablist", { name: labels.lookupLabel });

    for (const [list, expectedLabels] of [
      [sectionList, labels.sectionTabs],
      [lookupList, labels.lookupTabs],
    ] as const) {
      const scroller = list.parentElement;
      expect(scroller).toHaveClass("scroll-area", "writing-tab-scroll");
      expect(scroller).toHaveAttribute("data-axis", "x");
      expect(scroller).toHaveAttribute("data-gutter", "auto");
      expect(scroller).toHaveAttribute("data-overscroll", "contain");
      expect(scroller).toHaveAttribute("data-scrollbar", "thin");
      for (const label of expectedLabels) {
        expect(within(list).getByRole("tab", { name: label })).toHaveTextContent(label);
      }
    }

    const firstSectionTab = within(sectionList).getByRole("tab", {
      name: labels.sectionTabs[0],
    });
    firstSectionTab.focus();
    fireEvent.keyDown(firstSectionTab, { key: "ArrowRight" });
    expect(within(sectionList).getByRole("tab", { name: labels.sectionTabs[1] })).toHaveFocus();
  });

  it("contains 240-380px inspector labels without ellipsis or document overflow", () => {
    const css = readFileSync(
      join(process.cwd(), "packages/client/src/modules/manuscript/WritingAidInspector.css"),
      "utf8",
    );

    expect(css).toMatch(/\.helper-panel\s*\{[^}]*min-width:\s*0;[^}]*overflow-x:\s*hidden;/s);
    expect(css).toMatch(
      /\.writing-tab-scroll\s*\{[^}]*width:\s*100%;[^}]*min-width:\s*0;[^}]*max-width:\s*100%;[^}]*scroll-padding-inline:/s,
    );
    expect(css).toMatch(
      /\.helper-modes\s*\{[^}]*width:\s*max-content;[^}]*min-width:\s*100%;[^}]*max-width:\s*none;[^}]*display:\s*flex;/s,
    );
    expect(css).toMatch(
      /\.writing-tool-tabs__list\s*\{[^}]*width:\s*max-content;[^}]*min-width:\s*100%;[^}]*max-width:\s*none;[^}]*display:\s*flex;/s,
    );
    expect(css).toMatch(
      /\.writing-tool-tabs__list\s*>\s*\.writing-tool-tab\s*\{[^}]*padding-inline:\s*var\(--space-3\);/s,
    );
    for (const selector of ["helper-mode-tab", "writing-tool-tab"]) {
      expect(css).toMatch(
        new RegExp(
          `>\\s*\\.${selector}\\s*\\{[^}]*min-width:\\s*max-content;[^}]*flex:\\s*1 0 max-content;[^}]*overflow:\\s*visible;[^}]*text-overflow:\\s*clip;`,
          "s",
        ),
      );
    }
    expect(css).not.toMatch(
      /(?:helper-mode-tab|writing-tool-tab)[^{]*\{[^}]*text-overflow:\s*ellipsis/s,
    );
  });

  it("changes no manuscript text on a free lookup without a result action", async () => {
    vi.spyOn(writingAssistanceApi, "status").mockResolvedValue({
      ok: true,
      installed: true,
      stale: false,
      version: "test",
    });
    vi.spyOn(writingAssistanceApi, "lookup").mockResolvedValue({
      ok: true,
      query: "Haus",
      locale: "de-DE",
      mode: "dictionary",
      version: "test",
      results: [
        {
          lemma: "Haus",
          partOfSpeech: "Substantiv",
          meaning: "Gebäude",
          values: [],
          source: "wiktionary",
        },
      ],
    });
    const onChange = vi.fn();
    const view = renderWritingAid({
      manuscript,
      figures,
      onChange,
      focus: false,
      onFocus: vi.fn(),
      inspectorOpen: true,
    });
    const rendered = within(view.container);
    await waitFor(() => expect(writingAssistanceApi.status).toHaveBeenCalled());
    fireEvent.click(rendered.getByRole("tab", { name: "Wörterbuch" }));
    fireEvent.change(rendered.getByLabelText("Suchbegriff"), { target: { value: "Haus" } });
    fireEvent.submit(
      requireValue(rendered.getByLabelText("Suchbegriff").closest("form"), "Lookup form missing"),
    );
    await rendered.findByText("Gebäude");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("shows only one area of the writing aid at a time", async () => {
    vi.spyOn(writingAssistanceApi, "status").mockResolvedValue({
      ok: true,
      installed: true,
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
    const view = renderWritingAid({
      manuscript,
      figures,
      onChange: vi.fn(),
      focus: false,
      onFocus: vi.fn(),
      inspectorOpen: true,
    });
    const rendered = within(view.container);
    await waitFor(() => expect(writingAssistanceApi.status).toHaveBeenCalled());
    expect(rendered.getByRole("tab", { name: "Grammatik" })).toHaveClass("helper-mode-tab");
    expect(rendered.getByLabelText("Suchbegriff")).toBeTruthy();
    expect(rendered.queryByRole("button", { name: "Text prüfen" })).toBeNull();
    expect(rendered.queryByText("Sonderzeichen")).toBeNull();
    fireEvent.click(rendered.getByRole("tab", { name: "Grammatik" }));
    expect(rendered.getByRole("button", { name: "Text prüfen" })).toBeTruthy();
    expect(rendered.queryByLabelText("Suchbegriff")).toBeNull();
    fireEvent.click(rendered.getByRole("tab", { name: "Einfügen" }));
    expect(rendered.getByText("Sonderzeichen")).toBeTruthy();
    expect(rendered.queryByRole("button", { name: "Text prüfen" })).toBeNull();
  });

  it("lists every used source exactly once", async () => {
    vi.spyOn(writingAssistanceApi, "status").mockResolvedValue({
      ok: true,
      installed: true,
      stale: false,
      version: "test",
      installedSources: [
        { name: "OpenThesaurus.de", url: "", license: "CC BY-SA 4.0", licenseUrl: "" },
      ],
    });
    vi.spyOn(writingAssistanceApi, "lookup").mockResolvedValue({
      ok: true,
      query: "gehen",
      locale: "de-DE",
      mode: "synonyms",
      version: "test",
      results: [
        {
          lemma: "laufen",
          partOfSpeech: "Verb",
          meaning: "",
          values: ["laufen", "schreiten"],
          source: "openthesaurus",
        },
        {
          lemma: "klappen",
          partOfSpeech: "Verb",
          meaning: "",
          values: ["klappen"],
          source: "openthesaurus",
        },
      ],
    });
    const view = renderWritingAid({
      manuscript,
      figures,
      onChange: vi.fn(),
      focus: false,
      onFocus: vi.fn(),
      inspectorOpen: true,
    });
    const rendered = within(view.container);
    await waitFor(() => expect(writingAssistanceApi.status).toHaveBeenCalled());
    fireEvent.change(rendered.getByLabelText("Suchbegriff"), { target: { value: "gehen" } });
    fireEvent.click(rendered.getByRole("tab", { name: "Synonyme" }));
    await rendered.findByText("schreiten");
    expect(rendered.getAllByText(/OpenThesaurus\.de · CC BY-SA 4\.0/)).toHaveLength(1);
  });

  it("takes the author's own terms to editing only in the management sheet", async () => {
    const withTerms = { ...manuscript, words: [{ w: "Traumweberin", d: "" }] };
    const view = renderWritingAid({
      manuscript: withTerms,
      figures,
      onChange: vi.fn(),
      focus: false,
      onFocus: vi.fn(),
      inspectorOpen: true,
    });
    const rendered = within(view.container);
    fireEvent.click(rendered.getByRole("tab", { name: "Einfügen" }));
    expect(rendered.getByRole("button", { name: "Traumweberin" })).toBeTruthy();
    expect(screen.queryByLabelText("Neuer Begriff")).toBeNull();
    fireEvent.click(rendered.getByRole("button", { name: "Eigene Begriffe verwalten" }));
    const sheet = within(screen.getByRole("dialog", { name: "Eigene Begriffe" }));
    expect(sheet.getByLabelText("Neuer Begriff")).toBeTruthy();
    expect(sheet.getByRole("button", { name: "Traumweberin entfernen" })).toBeTruthy();
  });

  it("changes no text on a grammar check without a confirmed replacement", async () => {
    vi.spyOn(writingAssistanceApi, "status").mockResolvedValue({
      ok: true,
      installed: true,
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
    const onChange = vi.fn();
    const view = renderWritingAid({
      manuscript,
      figures,
      onChange,
      focus: false,
      onFocus: vi.fn(),
      inspectorOpen: true,
    });
    const rendered = within(view.container);
    await waitFor(() => expect(writingAssistanceApi.status).toHaveBeenCalled());
    fireEvent.click(rendered.getByRole("tab", { name: "Grammatik" }));
    fireEvent.click(rendered.getByRole("button", { name: "Text prüfen" }));
    await waitFor(() =>
      expect(writingAssistanceApi.checkGrammar).toHaveBeenCalledWith(
        "Hallo Welt",
        ["Testfigur"],
        [],
        expect.any(AbortSignal),
      ),
    );
    expect(onChange).not.toHaveBeenCalled();
  });

  it("takes a suggestion away when an undo moves the text under it (F-204s7-1)", async () => {
    vi.spyOn(writingAssistanceApi, "status").mockResolvedValue({
      ok: true,
      installed: true,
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
          from: 14,
          to: 20,
          ruleId: "SPELL",
          category: "Rechtschreibung",
          message: "Möglicher Fehler",
          replacements: ["Fahrrad"],
        },
      ],
    });
    const withBody = (body: string) => ({
      chapters: [{ ...manuscript.chapters[0], body }],
    });
    const props = {
      figures,
      onChange: vi.fn(),
      focus: false,
      onFocus: vi.fn(),
      inspectorOpen: true,
    };
    const view = renderWritingAid({
      ...props,
      manuscript: withBody("Kern sah ein  Fahrad am Tor."),
    });
    const rendered = within(view.container);
    fireEvent.click(rendered.getByRole("tab", { name: "Grammatik" }));
    // Stands only once the status is there; a click before it would ask for nothing.
    await rendered.findByText(/LanguageTool 6\.6/);
    // Nothing was checked yet, so nothing is said about the text (F-706s1-3).
    expect(rendered.queryByText("Keine offenen Grammatikhinweise.")).toBeNull();
    fireEvent.click(rendered.getByRole("button", { name: "Text prüfen" }));
    fireEvent.click(await rendered.findByRole("button", { name: /Fahrad/ }));
    expect(rendered.getByRole("button", { name: "Fahrrad" })).toBeTruthy();

    // The undo of the application hands down the earlier text with a new epoch.
    view.rerender(
      <TestProviders>
        <TextWorkspace {...props} manuscript={withBody("Ein Fahrad am Tor. Lau kam.")} epoch={1} />
      </TestProviders>,
    );
    expect(rendered.queryByRole("button", { name: "Fahrrad" })).toBeNull();
    expect(rendered.queryByText("Möglicher Fehler")).toBeNull();
    expect(rendered.queryByText("Keine offenen Grammatikhinweise.")).toBeNull();
    expect(props.onChange).not.toHaveBeenCalled();
  });

  it("hides the grammar check when the edition does not support it", async () => {
    vi.spyOn(writingAssistanceApi, "status").mockResolvedValue({
      ok: true,
      installed: true,
      stale: false,
      version: "test",
      grammar: {
        supported: false,
        unsupportedReason: "Nicht in dieser Ausgabe enthalten.",
        available: false,
        installed: false,
        running: false,
        version: "6.6",
        javaVersion: null,
        javaRequired: 17,
        externalConfigured: false,
        externalEnabled: false,
        download: { url: "", checksum: "", license: "LGPL" },
      },
    });
    const view = renderWritingAid({
      manuscript,
      figures,
      onChange: vi.fn(),
      focus: false,
      onFocus: vi.fn(),
      inspectorOpen: true,
    });
    const rendered = within(view.container);
    await waitFor(() => expect(writingAssistanceApi.status).toHaveBeenCalled());
    expect(rendered.queryByRole("button", { name: "Text prüfen" })).toBeNull();
    expect(rendered.queryByRole("tab", { name: "Grammatik" })).toBeNull();
    // The author's own words need no LanguageTool.
    expect(rendered.getByRole("tab", { name: "Stil" })).toBeTruthy();
    expect(rendered.getByRole("tab", { name: "Wörterbuch" })).toBeTruthy();
    expect(rendered.getByRole("tab", { name: "Einfügen" })).toBeTruthy();
  });
});

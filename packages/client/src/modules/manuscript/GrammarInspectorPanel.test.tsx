import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WritingAssistanceStatus } from "../../platform";
import { CapabilitiesProvider } from "../../shared/capabilities";
import { GrammarInspectorPanel } from "./GrammarInspectorPanel";
import type { Chapter, Manuscript, WritingIssue } from "./model";
import { TestProviders } from "./TextWorkspace.testSupport";

const current: Chapter = { id: "chapter", title: "Chapter", body: "Helo world", note: "" };
const manuscript: Manuscript = { chapters: [current], grammarMode: "manual" };
const issue: WritingIssue = {
  id: "issue",
  from: 0,
  to: 4,
  ruleId: "SPELL",
  category: "Spelling",
  message: "Possible typo",
  replacements: ["Hello"],
};
const status: WritingAssistanceStatus = {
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
};

describe("GrammarInspectorPanel", () => {
  afterEach(cleanup);
  it.each([
    ["the text was checked", true, "Keine offenen Grammatikhinweise."],
    ["it was not", false, ""],
  ])("says that nothing is open only when it knows: %s (F-706s1-3)", (_, checked, words) => {
    render(
      <TestProviders>
        <GrammarInspectorPanel
          current={current}
          manuscript={manuscript}
          status={status}
          issues={[]}
          checked={checked}
          selectedIssue={null}
          phase="idle"
          onCheck={vi.fn()}
          onInstall={vi.fn()}
          onSelectIssue={vi.fn()}
          onApplyIssue={vi.fn()}
          onGrammarMode={vi.fn()}
          onGroupsOff={vi.fn()}
        />
      </TestProviders>,
    );
    expect(screen.getByRole("status")).toHaveTextContent(words || /^$/);
  });

  it("separates issue selection from applying a replacement", () => {
    const onSelectIssue = vi.fn();
    const onApplyIssue = vi.fn();
    const common = {
      current,
      manuscript,
      status,
      issues: [issue],
      checked: true,
      phase: "idle" as const,
      onCheck: vi.fn(),
      onInstall: vi.fn(),
      onSelectIssue,
      onApplyIssue,
      onGrammarMode: vi.fn(),
      onGroupsOff: vi.fn(),
    };
    const view = render(
      <TestProviders>
        <GrammarInspectorPanel {...common} selectedIssue={null} />
      </TestProviders>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Helo" }));
    expect(onSelectIssue).toHaveBeenCalledWith(issue);
    expect(onApplyIssue).not.toHaveBeenCalled();

    view.rerender(
      <TestProviders>
        <GrammarInspectorPanel {...common} selectedIssue={issue} />
      </TestProviders>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Hello" }));
    expect(onApplyIssue).toHaveBeenCalledWith(issue, "Hello");
  });

  it.each([
    ["the status", { installable: false }, {}],
    ["the grammar status", {}, { installable: false }],
  ])("offers no LanguageTool install when %s is not installable", (_, top, inner) => {
    const missing: WritingAssistanceStatus = {
      ...status,
      ...top,
      grammar: { ...status.grammar!, available: false, installed: false, ...inner },
    };
    render(
      <TestProviders>
        <GrammarInspectorPanel
          current={current}
          manuscript={manuscript}
          status={missing}
          issues={[]}
          checked
          selectedIssue={null}
          phase="idle"
          onCheck={vi.fn()}
          onInstall={vi.fn()}
          onSelectIssue={vi.fn()}
          onApplyIssue={vi.fn()}
          onGrammarMode={vi.fn()}
          onGroupsOff={vi.fn()}
        />
      </TestProviders>,
    );

    expect(screen.getByText("Wird vom Betreiber eingerichtet")).toBeVisible();
    expect(screen.queryByRole("button", { name: /installieren/i })).not.toBeInTheDocument();
  });

  it("offers the LanguageTool install when the server is installable", () => {
    render(
      <TestProviders>
        <GrammarInspectorPanel
          current={current}
          manuscript={manuscript}
          status={{
            ...status,
            grammar: { ...status.grammar!, available: false, installed: false },
          }}
          issues={[]}
          checked
          selectedIssue={null}
          phase="idle"
          onCheck={vi.fn()}
          onInstall={vi.fn()}
          onSelectIssue={vi.fn()}
          onApplyIssue={vi.fn()}
          onGrammarMode={vi.fn()}
          onGroupsOff={vi.fn()}
        />
      </TestProviders>,
    );

    expect(screen.queryByText("Wird vom Betreiber eingerichtet")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "LanguageTool lokal installieren" })).toBeVisible();
  });

  it("shows the LanguageTool attribution for an enabled external server without a local install", () => {
    render(
      <TestProviders>
        <GrammarInspectorPanel
          current={current}
          manuscript={manuscript}
          status={{
            ...status,
            grammar: {
              ...status.grammar!,
              installed: false,
              externalConfigured: true,
              externalEnabled: true,
            },
          }}
          issues={[]}
          checked
          selectedIssue={null}
          phase="idle"
          onCheck={vi.fn()}
          onInstall={vi.fn()}
          onSelectIssue={vi.fn()}
          onApplyIssue={vi.fn()}
          onGrammarMode={vi.fn()}
          onGroupsOff={vi.fn()}
        />
      </TestProviders>,
    );

    expect(screen.getByText("Quellen und Lizenzen")).toBeVisible();
    expect(screen.getByText("LanguageTool 6.6 · LGPL")).toBeVisible();
  });

  it("exposes checking as progress rather than mutable placeholder copy", () => {
    render(
      <TestProviders>
        <GrammarInspectorPanel
          current={current}
          manuscript={manuscript}
          status={status}
          issues={[]}
          checked
          selectedIssue={null}
          phase="checking"
          onCheck={vi.fn()}
          onInstall={vi.fn()}
          onSelectIssue={vi.fn()}
          onApplyIssue={vi.fn()}
          onGrammarMode={vi.fn()}
          onGroupsOff={vi.fn()}
        />
      </TestProviders>,
    );

    expect(screen.getByRole("progressbar", { name: /Prüfe/ })).toBeVisible();
  });

  // T-102: the server's capabilities decide; the status fields are only the fallback.
  function renderWithCapabilities(grammarInstall: boolean, writingDataInstall: boolean) {
    render(
      <TestProviders>
        <CapabilitiesProvider
          value={{
            multiUser: false,
            signOut: false,
            deviceSync: true,
            grammarInstall,
            writingDataInstall,
          }}
        >
          <GrammarInspectorPanel
            current={current}
            manuscript={manuscript}
            status={{
              ...status,
              installable: !writingDataInstall,
              grammar: {
                ...status.grammar!,
                available: false,
                installed: false,
                installable: !grammarInstall,
              },
            }}
            issues={[]}
            checked
            selectedIssue={null}
            phase="idle"
            onCheck={vi.fn()}
            onInstall={vi.fn()}
            onSelectIssue={vi.fn()}
            onApplyIssue={vi.fn()}
            onGrammarMode={vi.fn()}
            onGroupsOff={vi.fn()}
          />
        </CapabilitiesProvider>
      </TestProviders>,
    );
  }

  it.each([
    ["grammarInstall", false, true],
    ["writingDataInstall", true, false],
  ])("offers no LanguageTool install when %s is off", (_, grammarInstall, writingDataInstall) => {
    renderWithCapabilities(grammarInstall, writingDataInstall);
    expect(screen.getByText("Wird vom Betreiber eingerichtet")).toBeVisible();
    expect(screen.queryByRole("button", { name: /installieren/i })).not.toBeInTheDocument();
  });

  it("offers the LanguageTool install when both flags allow it, whatever the status says", () => {
    renderWithCapabilities(true, true);
    expect(screen.queryByText("Wird vom Betreiber eingerichtet")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "LanguageTool lokal installieren" })).toBeVisible();
  });

  it("says that a check is still pending, not that there is nothing (T-286)", () => {
    render(
      <TestProviders>
        <GrammarInspectorPanel
          current={current}
          manuscript={manuscript}
          status={status}
          issues={[]}
          checked={false}
          phase="pending"
          selectedIssue={null}
          onCheck={vi.fn()}
          onInstall={vi.fn()}
          onSelectIssue={vi.fn()}
          onApplyIssue={vi.fn()}
          onGrammarMode={vi.fn()}
          onGroupsOff={vi.fn()}
        />
      </TestProviders>,
    );
    expect(screen.getByText("Prüfung ausstehend")).toBeInTheDocument();
    expect(screen.queryByText("Keine offenen Grammatikhinweise.")).toBeNull();
  });

  it("switches a rule group off and on again and keeps a name it does not know", () => {
    const onGroupsOff = vi.fn();
    const panel = (over: { off?: string[]; available?: boolean } = {}) => (
      <TestProviders>
        <GrammarInspectorPanel
          current={current}
          manuscript={{ ...manuscript, grammarGroupsOff: over.off }}
          status={{
            ...status,
            grammar: status.grammar && { ...status.grammar, available: over.available ?? true },
          }}
          issues={[]}
          checked
          selectedIssue={null}
          phase="idle"
          onCheck={vi.fn()}
          onInstall={vi.fn()}
          onSelectIssue={vi.fn()}
          onApplyIssue={vi.fn()}
          onGrammarMode={vi.fn()}
          onGroupsOff={onGroupsOff}
        />
      </TestProviders>
    );
    const view = render(panel());
    fireEvent.click(screen.getByText("Regeln"));
    const boxes = () =>
      screen
        .getAllByRole<HTMLInputElement>("checkbox")
        .map((box) => [box.labels?.[0]?.textContent, box.checked]);
    expect(boxes()).toEqual([
      ["Grammatik", true],
      ["Rechtschreibung", true],
      ["Zeichensetzung", true],
      ["Wortwahl und Ausdruck", true],
    ]);
    fireEvent.click(screen.getByRole("checkbox", { name: "Zeichensetzung" }));
    expect(onGroupsOff).toHaveBeenLastCalledWith(["punctuation"]);

    view.rerender(panel({ off: ["dialogue", "punctuation"] }));
    expect(boxes()[2]).toEqual(["Zeichensetzung", false]);
    fireEvent.click(screen.getByRole("checkbox", { name: "Zeichensetzung" }));
    expect(onGroupsOff).toHaveBeenLastCalledWith(["dialogue"]);

    view.rerender(panel({ available: false }));
    expect(screen.queryAllByRole("checkbox")).toEqual([]);
  });
});

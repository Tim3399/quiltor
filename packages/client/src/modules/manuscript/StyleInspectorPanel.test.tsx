import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WritingAssistanceStatus } from "../../platform";
import type { Chapter, WritingIssue } from "./model";
import { StyleInspectorPanel, type StyleInspectorPanelProps } from "./StyleInspectorPanel";
import { TestProviders } from "./TextWorkspace.testSupport";

const body = "Er ging eben. Eben ging er. Es wurde gesagt.";
const current: Chapter = { id: "chapter", title: "", body, note: "" };
const status = {
  ok: true,
  grammar: { available: true, installed: true, version: "6.6", download: { license: "LGPL" } },
} as WritingAssistanceStatus;
const missing = {
  ok: true,
  grammar: { available: false, installed: false, javaVersion: 17, javaRequired: 17 },
} as WritingAssistanceStatus;

const finding = (category: string, from: number, to: number): WritingIssue => ({
  id: `${category}-${from}`,
  from,
  to,
  ruleId: "RULE",
  category,
  message: `Hinweis ${from}`,
  replacements: ["statt dessen"],
  style: true,
});
const later = finding("fillerWord", 14, 18);
const first = finding("fillerWord", 8, 12);
const passive = finding("passive", 28, 44);

afterEach(cleanup);

function panel(over: Partial<StyleInspectorPanelProps> = {}, check: object = {}) {
  const style = {
    issues: [passive, later, first],
    selected: null,
    phase: "idle",
    error: "",
    checked: true,
    outdated: false,
    check: vi.fn(),
    select: vi.fn(),
    ...check,
  } as StyleInspectorPanelProps["style"];
  const props: StyleInspectorPanelProps = {
    current,
    manuscript: { chapters: [current] },
    status,
    style,
    grammarPhase: "idle",
    grammarError: "",
    onInstall: vi.fn(),
    onReveal: vi.fn(),
    onSettings: vi.fn(),
    ...over,
  };
  const element = (next: Partial<StyleInspectorPanelProps> = {}) => (
    <TestProviders>
      <StyleInspectorPanel {...props} {...next} />
    </TestProviders>
  );
  const view = render(element());
  return {
    props,
    rerender: (next: Partial<StyleInspectorPanelProps>) => view.rerender(element(next)),
  };
}

const group = (name: string) => screen.getByRole("button", { name });

describe("StyleInspectorPanel", () => {
  it("lists the findings by category with their count, in the order of the text", () => {
    panel();
    expect(group("Füllwörter2")).toHaveAttribute("aria-expanded", "true");
    expect(group("Passiv1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Lange Sätze/ })).toBeNull();
    const rows = within(document.getElementById("style-fillerWord-content") as HTMLElement);
    expect(rows.getAllByRole("button").map((row) => row.textContent)).toEqual(["eben", "Eben"]);
    expect(screen.getByRole("status")).toHaveTextContent("3 Hinweise gefunden.");
  });

  it("selects a finding and goes to its place, and offers no other wording", () => {
    const { props, rerender } = panel();
    fireEvent.click(screen.getByRole("button", { name: "eben" }));
    expect(props.style.select).toHaveBeenCalledWith(first);
    expect(props.onReveal).toHaveBeenCalledWith(first);
    rerender({ style: { ...props.style, selected: first } });
    expect(screen.getByText("Hinweis 8")).toBeTruthy();
    expect(screen.queryByText("statt dessen")).toBeNull();
  });

  it("opens the folded group of a finding that was selected in the text", () => {
    const { props, rerender } = panel();
    fireEvent.click(group("Passiv1"));
    expect(group("Passiv1")).toHaveAttribute("aria-expanded", "false");
    rerender({ style: { ...props.style, selected: passive } });
    expect(group("Passiv1")).toHaveAttribute("aria-expanded", "true");
    // The author may fold it again.
    fireEvent.click(group("Passiv1"));
    expect(group("Passiv1")).toHaveAttribute("aria-expanded", "false");
  });

  it("shows a long list in steps, and the selected finding in any case", () => {
    const issues = Array.from({ length: 45 }, (_, index) =>
      finding("fillerWord", index, index + 1),
    );
    const { props, rerender } = panel({}, { issues });
    const rows = () => document.querySelectorAll("#style-fillerWord-content li").length;
    expect(rows()).toBe(20);
    fireEvent.click(screen.getByRole("button", { name: "Mehr anzeigen" }));
    expect(rows()).toBe(40);
    rerender({ style: { ...props.style, selected: issues[44] as WritingIssue } });
    expect(rows()).toBe(45);
    expect(screen.queryByRole("button", { name: "Mehr anzeigen" })).toBeNull();
  });

  it("shortens a sentence that is a finding", () => {
    const long = "Wort ".repeat(60);
    panel(
      { current: { ...current, body: long } },
      { issues: [finding("longSentence", 0, long.length)] },
    );
    expect(screen.getByRole("button", { name: /^Wort .* …$/ }).textContent?.length).toBeLessThan(
      90,
    );
  });

  it("switches a category off and stores a threshold within its range", () => {
    const manuscript = {
      chapters: [current],
      styleGroupsOff: ["rhythm"],
      styleThresholds: { rhythm: 3 },
    };
    const { props } = panel({ manuscript });
    fireEvent.click(screen.getByText("Regeln"));
    fireEvent.click(screen.getByRole("checkbox", { name: "Passiv" }));
    expect(props.onSettings).toHaveBeenLastCalledWith({ styleGroupsOff: ["rhythm", "passive"] });

    const field = screen.getByLabelText("Höchstens so viele Wörter je Satz");
    expect(field).toHaveValue(40);
    fireEvent.change(field, { target: { value: "25" } });
    expect(props.onSettings).toHaveBeenLastCalledWith({
      styleThresholds: { rhythm: 3, longSentence: 25 },
    });
    fireEvent.change(field, { target: { value: "101" } });
    expect(props.onSettings).toHaveBeenCalledTimes(2);
    expect(field).toBeInvalid();
  });

  it("asks for a number only where LanguageTool takes one", () => {
    panel({ manuscript: { chapters: [current], styleGroupsOff: ["passive"] } });
    fireEvent.click(screen.getByText("Regeln"));
    // Five categories take one; the one that is off does not ask.
    expect(screen.getAllByRole("spinbutton")).toHaveLength(4);
    expect(screen.getAllByRole("checkbox")).toHaveLength(6);
  });

  it("says why there is no check, in the sentence of the grammar tab", () => {
    panel({ status: missing }, { issues: [], checked: false });
    expect(
      screen.getByText("Die lokale Grammatikprüfung ist noch nicht installiert."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stil prüfen" })).toBeDisabled();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("says that nothing was found only after a check", () => {
    const { props, rerender } = panel({}, { issues: [], checked: false });
    expect(screen.queryByText("Keine Stilhinweise gefunden.")).toBeNull();
    rerender({ style: { ...props.style, checked: true } });
    expect(screen.getByRole("status")).toHaveTextContent("Keine Stilhinweise gefunden.");
    rerender({ style: { ...props.style, checked: true, outdated: true } });
    expect(screen.getByText("Text oder Regeln haben sich seit der Prüfung geändert.")).toBeTruthy();
    rerender({ style: { ...props.style, phase: "error", error: "Ging nicht." } });
    expect(screen.getByText("Ging nicht.")).toBeTruthy();
  });
});

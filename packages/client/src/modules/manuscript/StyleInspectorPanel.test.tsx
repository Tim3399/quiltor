import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WritingAssistanceStatus } from "../../platform";
import type { Chapter, WritingIssue } from "./model";
import { StyleInspectorPanel, type StyleInspectorPanelProps } from "./StyleInspectorPanel";
import { TestProviders } from "./TextWorkspace.testSupport";
import { STYLE_OFF_AT_FIRST } from "./writingStyle";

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
    unfinished: null,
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
    expect(props.onReveal).toHaveBeenLastCalledWith(first, false);
    rerender({ style: { ...props.style, selected: first } });
    expect(screen.getByText("Hinweis 8")).toBeTruthy();
    expect(screen.queryByText("statt dessen")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Im Text zeigen" }));
    expect(props.onReveal).toHaveBeenLastCalledWith(first, true);
  });

  it("closes the open finding when it is pressed again", () => {
    const { props } = panel({}, { selected: first });
    const row = screen.getByRole("button", { name: "eben" });
    expect(row).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(row);
    expect(props.style.select).toHaveBeenCalledExactlyOnceWith(null);
    expect(props.onReveal).not.toHaveBeenCalled();
  });

  it("leads nowhere while another text stands in the editor", () => {
    const { props } = panel({ onReveal: undefined }, { selected: first });
    expect(screen.getByText("Hinweis 8")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Im Text zeigen" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Eben" }));
    expect(props.style.select).toHaveBeenCalledWith(later);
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

  it("starts from the presets when the first category is switched on or off", () => {
    const { props } = panel();
    fireEvent.click(screen.getByText("Regeln"));
    const on = screen.getAllByRole("checkbox").filter((box) => (box as HTMLInputElement).checked);
    expect(on).toHaveLength(4);
    fireEvent.click(screen.getByRole("checkbox", { name: "Passiv" }));
    expect(props.onSettings).toHaveBeenLastCalledWith({
      styleGroupsOff: STYLE_OFF_AT_FIRST.filter((name) => name !== "passive"),
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "Phrasen" }));
    expect(props.onSettings).toHaveBeenLastCalledWith({
      styleGroupsOff: [...STYLE_OFF_AT_FIRST, "phrase"],
    });
  });

  it("asks for a number only where LanguageTool takes one", () => {
    panel({ manuscript: { chapters: [current], styleGroupsOff: ["passive"] } });
    fireEvent.click(screen.getByText("Regeln"));
    // Five categories take one; the one that is off does not ask.
    expect(screen.getAllByRole("spinbutton")).toHaveLength(4);
    expect(screen.getAllByRole("checkbox")).toHaveLength(13);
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

  it("says beside the finds how much of the chapter was checked", () => {
    const { props, rerender } = panel({}, { unfinished: { checked: 12, total: 40 } });
    const said = "12 von 40 Absätzen geprüft. Für die übrigen kam rechtzeitig keine Antwort.";
    expect(screen.getByText(said)).toBeTruthy();
    expect(group("Passiv1")).toBeTruthy();
    rerender({ style: { ...props.style, phase: "checking" } });
    expect(screen.queryByText(said)).toBeNull();
  });

  it("puts a single word on the list of ignored words, and no sentence", () => {
    const { props, rerender } = panel(
      { manuscript: { chapters: [current], styleWords: ["Eben", "nun"] } },
      { selected: first },
    );
    fireEvent.click(screen.getByRole("button", { name: "„eben“ ignorieren" }));
    expect(props.onSettings).toHaveBeenCalledExactlyOnceWith({
      styleIgnoredWords: ["eben"],
      styleWords: ["nun"],
    });
    rerender({ style: { ...props.style, selected: passive } });
    expect(screen.getByText("Hinweis 28")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /ignorieren$/ })).toBeNull();
  });

  it("adds a word to a list and removes it", () => {
    const { props } = panel({
      manuscript: { chapters: [current], styleWords: ["nun"], styleIgnoredWords: ["ja"] },
    });
    fireEvent.click(screen.getByText("Wortlisten"));
    const field = screen.getByLabelText("Diese Wörter melden", { selector: "input" });
    // The longest word the document takes.
    expect(field).toHaveAttribute("maxlength", "100");
    fireEvent.change(field, { target: { value: " plötzlich " } });
    fireEvent.click(screen.getByRole("button", { name: "Wort zum Melden hinzufügen" }));
    expect(props.onSettings).toHaveBeenLastCalledWith({ styleWords: ["nun", "plötzlich"] });
    expect(field).toHaveValue("");
    // Nothing changes, so nothing is saved.
    fireEvent.change(field, { target: { value: "Nun" } });
    fireEvent.click(screen.getByRole("button", { name: "Wort zum Melden hinzufügen" }));
    expect(props.onSettings).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "ja entfernen" }));
    expect(props.onSettings).toHaveBeenLastCalledWith({ styleIgnoredWords: [] });
  });

  it("says when a list is full", () => {
    const styleWords = Array.from({ length: 500 }, (_, index) => `wort${index}`);
    panel({ manuscript: { chapters: [current], styleWords } });
    fireEvent.click(screen.getByText("Wortlisten"));
    expect(screen.getByText("Die Liste ist mit 500 Wörtern voll.")).toBeTruthy();
    // Asked of the two forms only: a search by label over the 500 chips takes seconds.
    const [report, ignore] = [...document.querySelectorAll<HTMLElement>("form.add-term")];
    expect(within(report).getByLabelText("Diese Wörter melden")).toBeDisabled();
    expect(within(ignore).getByLabelText("Diese Wörter ignorieren")).toBeEnabled();
  });

  it("shows the author's own words where there is no LanguageTool", () => {
    const own = { ...finding("ownWord", 8, 12), message: "Von dir" };
    const { rerender } = panel({ status: missing }, { issues: [own], checked: false });
    expect(group("Eigene Wörter1")).toBeTruthy();
    expect(screen.getByText("Die Wörter auf deiner Liste findet Quiltor trotzdem.")).toBeTruthy();

    // An edition without the check offers neither the check nor its rules.
    const grammar = missing.grammar && { ...missing.grammar, supported: false };
    rerender({ status: { ...missing, grammar } });
    expect(group("Eigene Wörter1")).toBeTruthy();
    expect(screen.getByText("Diese Ausgabe von Quiltor enthält keine Stilprüfung.")).toBeTruthy();
    expect(screen.queryByText(/noch nicht installiert/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Stil prüfen" })).toBeNull();
    expect(screen.queryByText("Regeln")).toBeNull();
    expect(screen.getByText("Wortlisten")).toBeTruthy();

    // Not known yet: nothing is said to be missing.
    rerender({ status: null });
    expect(screen.queryByText(/noch nicht installiert/)).toBeNull();
    expect(group("Eigene Wörter1")).toBeTruthy();
  });
});

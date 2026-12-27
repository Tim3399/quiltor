import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import schema from "../../../../../contracts/application-api/manuscript/v1.schema.json";
import { I18nProvider, uiLocaleStorageKey } from "../../i18n";
import { BookLayoutInspector } from "./BookLayoutInspector";
import { type BookLayoutSettings, resolveBookLayout } from "./bookLayout";

afterEach(() => {
  cleanup();
  localStorage.removeItem(uiLocaleStorageKey);
});

function InspectorHarness({ initial = resolveBookLayout() }: { initial?: BookLayoutSettings }) {
  const [settings, setSettings] = useState(initial);
  return (
    <I18nProvider>
      <BookLayoutInspector settings={settings} onChange={setSettings} onClose={() => {}} />
      <output data-testid="settings">{JSON.stringify(settings)}</output>
    </I18nProvider>
  );
}

describe("BookLayoutInspector", () => {
  it("applies a page format with its physical dimensions", () => {
    render(<InspectorHarness />);
    fireEvent.change(screen.getByLabelText("Seitenformat"), { target: { value: "a5" } });
    const settings = JSON.parse(screen.getByTestId("settings").textContent || "{}");
    expect(settings).toMatchObject({ pageFormat: "a5", pageWidthMm: 148, pageHeightMm: 210 });
  });

  it.each([
    ["de", "5,5 × 8,5″"],
    ["en", "5.5 × 8.5″"],
  ])("names the digest format with the decimal mark of the %s interface", (locale, name) => {
    localStorage.setItem(uiLocaleStorageKey, locale);
    render(<InspectorHarness />);
    expect(screen.getByRole("option", { name })).toHaveValue("5.5x8.5");
  });

  it("starts with the chapter number off and lets the switch turn it on", () => {
    render(<InspectorHarness />);
    const toggle = screen.getByRole("switch", { name: "Kapitelnummer anzeigen" });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(JSON.parse(screen.getByTestId("settings").textContent || "{}").chapterNumber).toBe(true);
  });

  it("keeps metadata when a preset is applied", () => {
    render(
      <InspectorHarness
        initial={{ ...resolveBookLayout(), bookTitle: "Nordlicht", author: "Mara" }}
      />,
    );
    fireEvent.change(screen.getByRole("combobox", { name: "Vorlage" }), {
      target: { value: "classic-paperback" },
    });
    const settings = JSON.parse(screen.getByTestId("settings").textContent || "{}");
    expect(settings).toMatchObject({
      preset: "classic-paperback",
      bookTitle: "Nordlicht",
      author: "Mara",
    });
  });

  it.each([
    "Zeilenhöhe",
    "Ausrichtung",
    "Silbentrennung",
    "Erste Zeile einrücken",
    "Einzug (em)",
    "Absatzabstand (em)",
    "Hurenkinder",
    "Schusterjungen",
  ])("explains %s on request", (field) => {
    render(<InspectorHarness />);
    const button = screen.getByRole("button", { name: `Hilfe zu ${field}` });
    fireEvent.click(button);
    const text = document.getElementById(button.getAttribute("aria-controls") ?? "");
    expect(text?.textContent).toMatch(/\./);
  });

  it("does not persist an empty or out-of-range numeric draft", () => {
    render(<InspectorHarness />);
    const fontSize = screen.getByLabelText("Schriftgröße (pt)");
    fireEvent.change(fontSize, { target: { value: "" } });
    expect(JSON.parse(screen.getByTestId("settings").textContent || "{}").fontSizePt).toBe(10.75);
    fireEvent.change(fontSize, { target: { value: "80" } });
    expect(JSON.parse(screen.getByTestId("settings").textContent || "{}").fontSizePt).toBe(10.75);
    fireEvent.change(screen.getByLabelText("Hurenkinder"), { target: { value: "2.5" } });
    expect(JSON.parse(screen.getByTestId("settings").textContent || "{}").widows).toBe(3);
  });
});

// T-697: a value the contract refuses kept the whole manuscript from being saved.
describe("the number fields of the book layout", () => {
  const rules = Object.entries(
    schema.$defs.bookLayout.properties as Record<
      string,
      { type?: string; minimum?: number; maximum?: number }
    >,
  ).filter(([, rule]) => rule.type === "number" || rule.type === "integer");
  /** What the contract refuses: the limits of the schema, and the room it asks for in words. */
  const refused = (layout: BookLayoutSettings) => [
    ...rules
      .filter(([key, { type, minimum = 0, maximum = 0 }]) => {
        const value = Number(layout[key]);
        return value < minimum || value > maximum || (type === "integer" && value % 1 !== 0);
      })
      .map(([key]) => key),
    ...(layout.pageWidthMm - layout.marginInnerMm - layout.marginOuterMm - layout.gutterMm < 30
      ? ["width"]
      : []),
    ...(layout.pageHeightMm - layout.marginTopMm - layout.marginBottomMm < 30 ? ["height"] : []),
  ];
  const custom = { ...resolveBookLayout(), pageFormat: "custom" as const };
  const fields = () => screen.getAllByRole<HTMLInputElement>("spinbutton", { hidden: true });
  const stored = () => JSON.parse(screen.getByTestId("settings").textContent || "{}");

  it.each(Array.from({ length: rules.length }, (_, index) => index))(
    "gives the manuscript only values it can be saved with at both ends (field %i)",
    (index) => {
      for (const end of ["min", "max"] as const) {
        render(<InspectorHarness initial={custom} />);
        expect(fields()).toHaveLength(rules.length);
        const field = fields()[index];
        const at = Number(field[end]);
        fireEvent.change(field, { target: { value: String(at) } });
        expect(Object.values(stored())).toContain(at);
        expect(refused(stored())).toEqual([]);
        const accepted = stored();
        const outside = end === "min" ? at - 1 : at + 1;
        fireEvent.change(field, { target: { value: String(outside) } });
        expect(stored()).toEqual(accepted);
        cleanup();
      }
    },
  );

  it.each([
    ["Hurenkinder", "widows"],
    ["Schusterjungen", "orphans"],
    ["Schriftgröße (pt)", "fontSizePt"],
    ["Zeilenhöhe", "lineHeight"],
  ] as const)("accepts all the contract accepts for %s", (label, key) => {
    render(<InspectorHarness />);
    const field = screen.getByLabelText<HTMLInputElement>(label);
    const { minimum, maximum } = schema.$defs.bookLayout.properties[key];
    expect([Number(field.min), Number(field.max)]).toEqual([minimum, maximum]);
  });
});

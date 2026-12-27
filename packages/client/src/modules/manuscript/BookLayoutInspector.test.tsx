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

  it("starts with the chapter number off and lets the box turn it on", () => {
    render(<InspectorHarness />);
    const toggle = screen.getByRole("checkbox", { name: "Kapitelnummer anzeigen" });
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
  const stored = () => JSON.parse(screen.getByTestId("settings").textContent || "{}");
  /** The fields in the order they stand in. */
  const keys = [
    "pageWidthMm",
    "pageHeightMm",
    "marginInnerMm",
    "marginOuterMm",
    "marginTopMm",
    "marginBottomMm",
    "gutterMm",
    "fontSizePt",
    "lineHeight",
    "firstLineIndentEm",
    "paragraphSpacingEm",
    "widows",
    "orphans",
    "chapterTopMm",
    "chapterTitleSizePt",
    "sceneSpaceBeforeMm",
    "sceneSpaceAfterMm",
  ] as const;
  const fieldOf = (key: (typeof keys)[number], layout: BookLayoutSettings) => {
    const all = screen.getAllByRole<HTMLInputElement>("spinbutton", { hidden: true });
    expect(all).toHaveLength(rules.length);
    const field = all[keys.indexOf(key)];
    expect(Number(field.value)).toBe(layout[key]);
    return field;
  };
  const custom = { ...resolveBookLayout(), pageFormat: "custom" as const };
  const page = (width: number, height: number, margins: number[]): BookLayoutSettings => {
    const [marginInnerMm, marginOuterMm, gutterMm, marginTopMm, marginBottomMm] = margins;
    return {
      ...custom,
      ...{ pageWidthMm: width, pageHeightMm: height, marginInnerMm, marginOuterMm, gutterMm },
      ...{ marginTopMm, marginBottomMm },
    };
  };
  const layouts = {
    // Here every end is the contract's own.
    "the default page": { layout: custom, ends: {} },
    // Here the page and the 30 mm for the text set them.
    "a page of A5's size": {
      layout: page(148, 210, [60, 20, 20, 90, 80]),
      ends: {
        pageWidthMm: { min: 130 },
        pageHeightMm: { min: 200 },
        marginInnerMm: { max: 78 },
        marginOuterMm: { max: 38 },
        gutterMm: { max: 38 },
        marginBottomMm: { max: 90 },
      },
    },
    "a page of 80 mm": {
      layout: page(80, 80, [20, 15, 5, 20, 15]),
      ends: {
        marginInnerMm: { max: 30 },
        marginOuterMm: { max: 25 },
        gutterMm: { max: 15 },
        marginTopMm: { max: 35 },
        marginBottomMm: { max: 30 },
      },
    },
  };

  describe.each(Object.entries(layouts))("on %s", (_name, { layout, ends }) => {
    it.each(keys)("%s takes exactly what the manuscript can be saved with", (key) => {
      const { minimum, maximum } = schema.$defs.bookLayout.properties[key];
      const expected = {
        min: minimum,
        max: maximum,
        ...(ends as Partial<Record<string, { min?: number; max?: number }>>)[key],
      };
      for (const end of ["min", "max"] as const) {
        render(<InspectorHarness initial={layout} />);
        const field = fieldOf(key, layout);
        expect(Number(field[end]), end).toBe(expected[end]);
        fireEvent.change(field, { target: { value: String(expected[end]) } });
        expect(stored()).toEqual({ ...layout, [key]: expected[end] });
        expect(refused(stored())).toEqual([]);
        const further = expected[end] + (end === "min" ? -0.1 : 0.1);
        fireEvent.change(field, { target: { value: further.toFixed(1) } });
        expect(stored(), `${end}, a tenth further`).toEqual({ ...layout, [key]: expected[end] });
        cleanup();
      }
    });
  });

  it("keeps a page format the margins leave no room on out of the manuscript", () => {
    const layout = page(300, 300, [80, 60, 20, 40, 40]);
    render(<InspectorHarness initial={layout} />);
    fireEvent.change(screen.getByLabelText("Seitenformat"), { target: { value: "a5" } });
    expect(refused(stored())).toEqual([]);
    expect(stored()).toEqual(layout);
  });
});

describe("every field of the book layout", () => {
  // Every field can be used here: a page of its own size, with chapter and page numbers.
  const layout: BookLayoutSettings = {
    ...resolveBookLayout(),
    pageFormat: "custom",
    chapterNumber: true,
  };
  const fields: [string, string, string | number | boolean][] = [
    ["bookTitle", "Buchtitel", "Nordlicht"],
    ["subtitle", "Untertitel", "Ein Roman"],
    ["author", "Autor:in", "Mara"],
    ["series", "Reihe", "Küste"],
    ["volume", "Band", "2"],
    ["showNovelLabel", "Bezeichnung „Roman“ anzeigen", false],
    ["showVersion", "Manuskriptfassung anzeigen", false],
    ["showDate", "Datum anzeigen", false],
    ["pageWidthMm", "Seitenbreite (mm)", 160],
    ["pageHeightMm", "Seitenhöhe (mm)", 230],
    ["marginInnerMm", "Innenrand (mm)", 21],
    ["marginOuterMm", "Außenrand (mm)", 22],
    ["marginTopMm", "Oberer Rand (mm)", 23],
    ["marginBottomMm", "Unterer Rand (mm)", 24],
    ["gutterMm", "Bundsteg (mm)", 2],
    ["mirrorMargins", "Ränder spiegeln", false],
    ["fontFamily", "Schrift", "literata"],
    ["fontSizePt", "Schriftgröße (pt)", 11],
    ["lineHeight", "Zeilenhöhe", 1.6],
    ["alignment", "Ausrichtung", "left"],
    ["hyphenation", "Silbentrennung", false],
    ["firstLineIndent", "Erste Zeile einrücken", false],
    ["firstLineIndentEm", "Einzug (em)", 1.5],
    ["paragraphSpacingEm", "Absatzabstand (em)", 0.5],
    ["widows", "Hurenkinder", 2],
    ["orphans", "Schusterjungen", 4],
    ["chapterStart", "Kapitel beginnen auf", "next-page"],
    ["chapterTopMm", "Abstand oben (mm)", 25],
    ["chapterNumber", "Kapitelnummer anzeigen", false],
    ["chapterNumberStyle", "Nummernstil", "chapter"],
    ["chapterTitle", "Kapiteltitel anzeigen", false],
    ["chapterAlignment", "Kapitelüberschrift ausrichten", "left"],
    ["chapterTitleSizePt", "Titelgröße (pt)", 20],
    ["dropCap", "Initiale verwenden", false],
    ["chapterFirstIndent", "Ersten Absatz einrücken", true],
    ["sceneSymbol", "Szenenzeichen", "***"],
    ["sceneSpaceBeforeMm", "Abstand davor (mm)", 7],
    ["sceneSpaceAfterMm", "Abstand danach (mm)", 8],
    ["pageNumbers", "Seitenzahlen anzeigen", false],
    ["pageNumberPosition", "Position", "top-outside"],
    ["hideChapterPageNumbers", "Auf Kapitelanfängen ausblenden", true],
    ["hideTitlePageNumber", "Auf der Titelseite ausblenden", false],
    ["numberFromFirstChapter", "Ab erstem Kapitel zählen", true],
  ];

  it("stands in the table below, but for the page format and the template", () => {
    const own = ["version", "preset", "pageFormat"];
    expect(fields.map(([key]) => key).sort()).toEqual(
      Object.keys(layout)
        .filter((key) => !own.includes(key))
        .sort(),
    );
  });

  it.each(fields)("%s is shown and changed as “%s”", (key, label, value) => {
    render(<InspectorHarness initial={layout} />);
    const field = screen.getByLabelText<HTMLInputElement>(label);
    if (typeof value === "boolean") {
      expect(field.checked).toBe(layout[key]);
      fireEvent.click(field);
    } else {
      expect(field.value).toBe(String(layout[key]));
      fireEvent.change(field, { target: { value: String(value) } });
    }
    expect(value).not.toBe(layout[key]);
    expect(JSON.parse(screen.getByTestId("settings").textContent || "{}")).toEqual({
      ...layout,
      [key]: value,
    });
  });
});

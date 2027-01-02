import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, uiLocaleStorageKey } from "../../i18n";
import { GardenDialog } from "./GardenDialog";
import type { GardenState } from "./gardenText";
import { SmallGarden } from "./SmallGarden";

afterEach(cleanup);

const state = (more: Partial<GardenState> = {}): GardenState => ({
  grown: 10,
  resting: false,
  wordsLeft: 60,
  minimum: 100,
  grewToday: false,
  ...more,
});
const show = (element: ReactElement) => render(<I18nProvider>{element}</I18nProvider>);
const forms = (container: ParentNode, stage: string) =>
  [...container.querySelectorAll(`use[data-stage="${stage}"]`)].map((use) =>
    use.getAttribute("data-form"),
  );

describe("the small garden", () => {
  it("is not there before the first day that counted", () => {
    const { container } = show(<SmallGarden {...state({ grown: 0 })} onOpen={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the newest five plants, says what is left and opens", () => {
    const onOpen = vi.fn();
    const { container } = show(<SmallGarden {...state({ grown: 100 })} onOpen={onOpen} />);
    expect(container.querySelectorAll("use")).toHaveLength(5);
    const button = screen.getByRole("button", {
      name: "Schreibgarten: 100 Tage gewachsen. Noch 60 Wörter, dann wächst etwas.",
    });
    expect(button).toHaveTextContent("100 Tage gewachsenNoch 60 Wörter, dann wächst etwas.");
    fireEvent.click(button);
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it.each([
    [{ wordsLeft: 1, grown: 1 }, "1 Tag gewachsen. Noch 1 Wort, dann wächst etwas."],
    [{ wordsLeft: 100, grown: 1 }, "1 Tag gewachsen. Noch 100 Wörter, dann wächst etwas."],
    [
      { wordsLeft: 3100, grown: 1 },
      "1 Tag gewachsen. Überarbeiten gehört dazu. Es geht nichts verloren.",
    ],
    [{ grewToday: true }, "10 Tage gewachsen. Heute ist etwas gewachsen."],
    [{ resting: true }, "10 Tage gewachsen. Der Garten ruht."],
    [{ grown: 1001, resting: true }, "Mehr als 1.000 Tage gewachsen. Der Garten ruht."],
  ])("is named by what it shows: %o", (more, text) => {
    show(<SmallGarden {...state(more)} onOpen={vi.fn()} />);
    expect(screen.getByRole("button")).toHaveAccessibleName(`Schreibgarten: ${text}`);
  });
});

describe("the large garden", () => {
  const open = (more: Partial<GardenState> = {}) =>
    show(<GardenDialog {...state(more)} onClose={vi.fn()} onChangeMinimum={vi.fn()} />);

  it("gives the picture a label and says the same as text", () => {
    open();
    const label = "Garten mit 3 Pflanzen, davon 2 mit Blüte";
    expect(screen.getByRole("img", { name: label })).toBeInTheDocument();
    expect(document.querySelector(".garden-view__numbers")).toHaveTextContent(
      `10 Tage gewachsen · ${label}`,
    );
    // The number is in the label and read there once.
    expect(document.querySelector('.garden-view__numbers [aria-hidden="true"]')).toHaveTextContent(
      label,
    );
    expect(screen.getByText("Noch 60 Wörter, dann wächst etwas.")).toBeInTheDocument();
  });

  const CLOSED =
    "Es geht nichts verloren. Sobald du weiterschreibst, öffnen sich die Blüten wieder.";
  const GROWS = "Es geht nichts verloren. Sobald du weiterschreibst, wächst er weiter.";
  const texts = () => [
    document.querySelector(".garden-view > p")?.textContent,
    document.querySelector(".garden-view__help")?.textContent ?? "",
    screen.queryByRole("img")?.getAttribute("aria-label") ?? "",
  ];
  const LEFT = "Noch 60 Wörter, dann wächst etwas.";
  const REST = "Der Garten ruht.";

  it.each([
    // days, resting, state, help, the picture's name
    [0, false, "Hier wächst etwas, sobald du an einem Tag 100 Wörter schreibst.", "", ""],
    [1, false, LEFT, "", "Garten mit 1 Pflanze, noch ohne Blüte"],
    [3, false, LEFT, "", "Garten mit 1 Pflanze, noch ohne Blüte"],
    [4, false, LEFT, "", "Garten mit 1 Pflanze in Blüte"],
    [5, false, LEFT, "", "Garten mit 2 Pflanzen, davon 1 mit Blüte"],
    [1, true, REST, GROWS, "Ruhender Garten mit 1 Pflanze, noch ohne Blüte"],
    [3, true, REST, GROWS, "Ruhender Garten mit 1 Pflanze, noch ohne Blüte"],
    [4, true, REST, CLOSED, "Ruhender Garten mit 1 Pflanze, die Blüten sind geschlossen"],
    [5, true, REST, CLOSED, "Ruhender Garten mit 2 Pflanzen, die Blüten sind geschlossen"],
  ])("says what is true at %i days, resting %s", (grown, resting, ...expected) => {
    open({ grown, resting });
    expect(texts()).toEqual(expected);
  });

  it("speaks of one word where the minimum is one", () => {
    open({ grown: 0, minimum: 1, wordsLeft: 1 });
    expect(texts()[0]).toBe("Hier wächst etwas, sobald du an einem Tag 1 Wort schreibst.");
    cleanup();
    open({ grown: 1, wordsLeft: 1 });
    expect(texts()[0]).toBe("Noch 1 Wort, dann wächst etwas.");
    expect(screen.getByText("1 Tag gewachsen", { exact: false })).toBeInTheDocument();
  });

  it("says it in English too", () => {
    localStorage.setItem(uiLocaleStorageKey, "en");
    try {
      open({ grown: 1, resting: true });
      expect(texts()).toEqual([
        "The garden is resting.",
        "Nothing is lost. It grows on as soon as you write.",
        "Resting garden with 1 plant, not in blossom yet",
      ]);
    } finally {
      localStorage.removeItem(uiLocaleStorageKey);
    }
  });

  it("closes every blossom at rest and keeps every plant", () => {
    open();
    const awake = [...document.querySelectorAll("use")].length;
    expect(forms(document, "blossom")).toEqual(["daisy-open", "tulip-open"]);
    cleanup();
    open({ resting: true });
    expect(document.querySelectorAll("use")).toHaveLength(awake);
    expect(forms(document, "blossom")).toEqual(["daisy-closed", "tulip-closed"]);
    expect(document.querySelectorAll('use[data-form$="-open"]')).toHaveLength(0);
    expect(screen.getByRole("img")).toHaveAccessibleName(
      "Ruhender Garten mit 3 Pflanzen, die Blüten sind geschlossen",
    );
    expect(screen.getByText(/Es geht nichts verloren/)).toBeInTheDocument();
  });

  it("shows bare soil and what makes it grow before the first day", () => {
    open({ grown: 0 });
    expect(screen.getByText(/sobald du an einem Tag 100 Wörter schreibst/)).toBeInTheDocument();
    expect(document.querySelectorAll(".garden-soil")).toHaveLength(1);
    expect(document.querySelectorAll("use")).toHaveLength(0);
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
  });

  it("leads to the minimum", () => {
    const onChangeMinimum = vi.fn();
    show(<GardenDialog {...state()} onClose={vi.fn()} onChangeMinimum={onChangeMinimum} />);
    fireEvent.click(screen.getByRole("button", { name: "Tagesminimum ändern" }));
    expect(onChangeMinimum).toHaveBeenCalledOnce();
  });

  it("stands still", () => {
    const css = readFileSync("packages/client/src/modules/garden/garden.css", "utf8");
    expect(css).not.toMatch(/(^|[\s;{])(animation|transition)[a-z-]*\s*:/);
  });
});

describe("a bed", () => {
  const places = (grown: number) => {
    const { container } = show(
      <GardenDialog {...state({ grown })} onClose={vi.fn()} onChangeMinimum={vi.fn()} />,
    );
    const found = [...container.ownerDocument.querySelectorAll(".garden-bed use")].map((use) =>
      use.getAttribute("transform")?.replace(/ scale.*/, ""),
    );
    cleanup();
    return found;
  };
  const across = (place = "") => Number(place.match(/\(([\d.]+)/)?.[1]);

  it("fills from the middle outward, and nothing that grew moves", () => {
    const [first] = places(1);
    expect(Math.abs(across(first) - 150)).toBeLessThan(10);
    const three = places(12);
    expect(three.map(across).filter((x) => x < across(first))).toHaveLength(1);
    expect(places(40)).toEqual(expect.arrayContaining(three));
  });
});

import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { GardenDialog } from "./GardenDialog";
import type { GardenState } from "./gardenText";
import { SmallGarden } from "./SmallGarden";

afterEach(cleanup);

const state = (more: Partial<GardenState> = {}): GardenState => ({
  grown: 10,
  resting: false,
  wordsToday: 40,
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
    [{ wordsToday: 99, grown: 1 }, "1 Tag gewachsen. Noch 1 Wort, dann wächst etwas."],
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
    expect(screen.getByText(`10 Tage gewachsen · ${label}`)).toBeInTheDocument();
    expect(screen.getByText("Heute 40 von 100 Wörtern")).toBeInTheDocument();
  });

  it.each([
    [1, "Garten mit 1 Pflanze, noch ohne Blüte"],
    [4, "Garten mit 1 Pflanze in Blüte"],
  ])("speaks of the single plant at %i days", (grown, label) => {
    open({ grown });
    expect(screen.getByRole("img", { name: label })).toBeInTheDocument();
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

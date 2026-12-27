import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../../i18n";
import { PlaceToolbar } from "./PlaceToolbar";

afterEach(cleanup);

function renderToolbar(placesCount: number, placesOnMapsCount?: number) {
  render(
    <I18nProvider>
      <PlaceToolbar
        placesCount={placesCount}
        placesOnMapsCount={placesOnMapsCount}
        selected={null}
        measuring={false}
        canUndo={false}
        canRedo={false}
        onAdd={vi.fn()}
        onAddMap={vi.fn()}
        onMeasuringToggle={vi.fn()}
        snapToGrid={false}
        onSnapToGridChange={vi.fn()}
        picturesVisible
        onPicturesVisibleChange={vi.fn()}
        boundToGround={false}
        onBoundToGroundChange={vi.fn()}
        hasGround={false}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
      />
    </I18nProvider>,
  );
}

describe("places toolbar title", () => {
  it("counts a single place in the singular", () => {
    renderToolbar(1);
    expect(screen.getByText("1 Ort")).toBeInTheDocument();
    expect(screen.queryByText("1 Orte")).toBeNull();
  });

  it("counts several places in the plural", () => {
    renderToolbar(3);
    expect(screen.getByText("3 Orte")).toBeInTheDocument();
  });

  it("names the places on opened-out maps beside the level's own count (T-379)", () => {
    renderToolbar(3, 59);
    expect(screen.getByText("3 Orte · 59 auf Karten")).toBeInTheDocument();
  });

  it("names a single place on a map in the singular", () => {
    renderToolbar(3, 1);
    expect(screen.getByText("3 Orte · 1 auf einer Karte")).toBeInTheDocument();
  });

  it("says nothing about maps when none of them holds a place", () => {
    renderToolbar(3, 0);
    expect(screen.getByText("3 Orte")).toBeInTheDocument();
    expect(screen.queryByText(/auf Karte/)).toBeNull();
  });
});

describe("places toolbar on a phone", () => {
  afterEach(() => vi.unstubAllGlobals());

  const stubWidth = (width: number) =>
    vi.stubGlobal(
      "matchMedia",
      (query: string) =>
        ({
          matches: query === "(max-width: 380px)" ? width <= 380 : false,
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    );

  it("keeps undo and redo in the row at every width (T-258)", () => {
    for (const width of [1280, 320]) {
      stubWidth(width);
      renderToolbar(1);
      expect(screen.getByRole("button", { name: "Rückgängig" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Wiederholen" })).toBeInTheDocument();
      cleanup();
    }
  });

  it('moves "Neue Karte" into the menu below 381 px and keeps it in the row above', () => {
    stubWidth(320);
    renderToolbar(1);
    expect(screen.queryByRole("button", { name: "Neue Karte" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));
    expect(screen.getByRole("menuitem", { name: "Neue Karte" })).toBeInTheDocument();
    cleanup();
    stubWidth(1280);
    renderToolbar(1);
    expect(screen.getByRole("button", { name: "Neue Karte" })).toBeInTheDocument();
  });
});

describe("places toolbar without a view menu (T-258)", () => {
  it("has map pictures as a pressed toggle and grid and bound view as checked menu items", () => {
    renderToolbar(1);
    expect(screen.queryByRole("button", { name: "Ansicht" })).toBeNull();
    expect(screen.getByRole("button", { name: "Kartenbilder" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));
    expect(screen.getByRole("menuitemcheckbox", { name: "Raster" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    expect(
      screen.getByRole("menuitemcheckbox", { name: "Ansicht auf die Karte begrenzen" }),
    ).toBeDisabled();
  });

  it("opens without a place and disables duplicate and delete one by one", () => {
    renderToolbar(1);
    fireEvent.click(screen.getByRole("button", { name: "Weitere Aktionen" }));
    expect(screen.getByRole("menuitem", { name: "Ort duplizieren" })).toBeDisabled();
    expect(screen.getByRole("menuitem", { name: "Ort löschen" })).toBeDisabled();
  });
});

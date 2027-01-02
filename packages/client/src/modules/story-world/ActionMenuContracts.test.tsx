import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "../../i18n";
import { PlaceToolbar } from "./places/PlaceToolbar";
import { MomentPanelMenu } from "./timeline/MomentHeader";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function openMenu(triggerName: string, key: "ArrowDown" | "ArrowUp" = "ArrowDown") {
  const trigger = screen.getByRole("button", { name: triggerName });
  expect(trigger).toHaveAttribute("aria-haspopup", "menu");
  expect(trigger).toHaveAttribute("aria-expanded", "false");
  trigger.focus();
  fireEvent.keyDown(trigger, { key });

  const menu = await screen.findByRole("menu");
  expect(trigger).toHaveAttribute("aria-expanded", "true");
  expect(trigger).toHaveAttribute("aria-controls", menu.id);
  return { menu, trigger };
}

function TimelineMenuFixture() {
  const { t } = useI18n();
  return (
    <MomentPanelMenu
      index={1}
      total={3}
      onMoveEarlier={vi.fn()}
      onMoveLater={vi.fn()}
      onDuplicate={vi.fn()}
      t={t}
    />
  );
}

describe("story-world action menu contracts", () => {
  it("keeps place actions in a compact sheet, with no delete among them (T-258)", async () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({
        matches: true,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    render(
      <I18nProvider>
        <PlaceToolbar
          placesCount={1}
          selected={{ id: "p1", name: "Hafen", type: "ort", x: 0, y: 0 }}
          measuring={false}
          canUndo={false}
          canRedo={false}
          onAdd={vi.fn()}
          onAddMap={vi.fn()}
          onMeasuringToggle={vi.fn()}
          snapToGrid
          onSnapToGridChange={vi.fn()}
          picturesVisible
          onPicturesVisibleChange={vi.fn()}
          boundToGround
          onBoundToGroundChange={vi.fn()}
          hasGround
          onDuplicate={vi.fn()}
        />
      </I18nProvider>,
    );

    const { menu, trigger } = await openMenu("Weitere Aktionen");
    expect(screen.getByRole("dialog", { name: "Weitere Aktionen" })).toHaveClass("ui-sheet");
    expect(within(menu).getByRole("separator")).toBeVisible();
    const duplicate = within(menu).getByRole("menuitem", { name: "Ort duplizieren" });
    expect(within(menu).queryByRole("menuitem", { name: "Ort löschen" })).toBeNull();

    fireEvent.keyDown(duplicate, { key: "Escape" });
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("opens moment actions with ArrowUp and restores focus after an outside click", async () => {
    render(
      <I18nProvider>
        <TimelineMenuFixture />
      </I18nProvider>,
    );

    const { menu, trigger } = await openMenu("Zeitpunktaktionen", "ArrowUp");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Früher", "Später", "Zeitpunkt duplizieren"]);

    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
  });
});

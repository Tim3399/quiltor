import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../../i18n";
import type { FigureState } from "../model";
import { FigureToolbar, type FigureToolbarProps } from "./FigureToolbar";
import { NO_HIDDEN_KINDS } from "./figureTypeFilter";

const state: FigureState = {
  nodes: [
    { id: "ada", x: 0, y: 0, name: "Ada", type: "person" },
    { id: "bela", x: 200, y: 0, name: "Bela", type: "person" },
  ],
  edges: [{ id: "allies", from: "ada", to: "bela", label: "Verbündet" }],
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderToolbar(overrides: Partial<FigureToolbarProps> = {}) {
  const props: FigureToolbarProps = {
    state,
    connecting: false,
    snapToGrid: true,
    relationshipsVisible: true,
    hiddenKinds: NO_HIDDEN_KINDS,
    timelineOpen: false,
    journeyOverlayOpen: false,
    canUndo: false,
    canRedo: false,
    onAddNode: vi.fn(),
    onKindHiddenChange: vi.fn(),
    onShowAllKinds: vi.fn(),
    onConnectingChange: vi.fn(),
    onSnapToGridChange: vi.fn(),
    onAlignAllNodes: vi.fn(),
    onRelationshipsVisibleChange: vi.fn(),
    onTimelineOpenChange: vi.fn(),
    onJourneyOverlayOpenChange: vi.fn(),
    onUndo: vi.fn(),
    onRedo: vi.fn(),
    onImport: vi.fn(),
    ...overrides,
  };
  render(
    <I18nProvider>
      <FigureToolbar {...props} />
    </I18nProvider>,
  );
  return props;
}

function expectStructuredItems(menu: HTMLElement) {
  for (const item of within(menu).getAllByRole("menuitem")) {
    expect(item.querySelector(".ui-menu__icon")).toBeInTheDocument();
    expect(item.querySelector(".ui-menu__label")).toBeInTheDocument();
  }
}

describe("FigureToolbar element count", () => {
  it("counts the same elements as the list, leaving map sheets out", () => {
    renderToolbar({
      state: {
        nodes: [
          ...state.nodes,
          { id: "karte", x: 0, y: 200, name: "Nordhafen", type: "ort", mapImageId: "bild-1" },
        ],
        edges: state.edges,
      },
    });
    expect(screen.getByText(/2 Elemente/)).toBeInTheDocument();
    expect(screen.queryByText(/3 Elemente/)).not.toBeInTheDocument();
  });
});

describe("FigureToolbar menus", () => {
  it("keeps every visible action inside the shared scrollable toolbar contract", () => {
    renderToolbar();

    const toolbar = screen.getByRole("toolbar", { name: "Figuren & Welt" });
    const actions = toolbar.querySelector(".workspace-toolbar__actions");
    expect(actions).toBeInTheDocument();
    expect(actions).toHaveAttribute("data-axis", "x");
    expect(toolbar.querySelectorAll(":scope > .workspace-toolbar__group")).toHaveLength(0);

    for (const button of within(toolbar).getAllByRole("button")) {
      expect(button).toHaveClass("ui-toolbar-button");
    }
    expect(within(toolbar).getByRole("button", { name: "Element" })).toHaveAttribute(
      "data-workspace-action",
      "create",
    );
  });

  it("opens the element menu from the keyboard and restores its trigger after selection", async () => {
    const props = renderToolbar();
    const trigger = screen.getByRole("button", { name: "Element" });

    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const menu = screen.getByRole("menu", { name: "Element erstellen" });
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(trigger).toHaveAttribute("aria-controls", menu.id);
    expectStructuredItems(menu);
    await waitFor(() =>
      expect(within(menu).getByRole("menuitem", { name: "Figur" })).toHaveFocus(),
    );

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Tier" }));
    expect(props.onAddNode).toHaveBeenCalledWith("tier");
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("has no view menu: relationships and paths are pressed toggles in the row (T-258)", () => {
    const props = renderToolbar();
    expect(screen.queryByRole("button", { name: "Ansicht" })).not.toBeInTheDocument();
    const relationships = screen.getByRole("button", { name: "Beziehungen" });
    expect(relationships).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(relationships);
    expect(props.onRelationshipsVisibleChange).toHaveBeenCalledWith(false);
    const paths = screen.getByRole("button", { name: "Wege" });
    expect(paths).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(paths);
    expect(props.onJourneyOverlayOpenChange).toHaveBeenCalledWith(true);
  });

  it("keeps grid and arrange in Verwalten as checked items and structured entries", async () => {
    const props = renderToolbar();
    const trigger = screen.getByRole("button", { name: "Verwalten" });
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "Verwalten" });
    expectStructuredItems(menu);
    expect(within(menu).getByRole("menuitem", { name: "Anordnen" })).toBeEnabled();
    const grid = within(menu).getByRole("menuitemcheckbox", { name: "Raster" });
    expect(grid).toHaveAttribute("aria-checked", "true");
    fireEvent.click(grid);
    expect(props.onSnapToGridChange).toHaveBeenCalledWith(false);
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("uses the shared dropdown focus path for the manage/import menu", async () => {
    const inputClick = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    renderToolbar();
    const trigger = screen.getByRole("button", { name: "Verwalten" });

    fireEvent.keyDown(trigger, { key: "ArrowUp" });
    const menu = screen.getByRole("menu", { name: "Verwalten" });
    expectStructuredItems(menu);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Import" }));

    expect(inputClick).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
  });
});

describe("FigureToolbar at phone width", () => {
  const stubWidth = (narrow: boolean, filterInMenu = narrow) =>
    vi.stubGlobal(
      "matchMedia",
      (query: string) =>
        ({
          matches:
            query === "(max-width: 479px)"
              ? narrow
              : query === "(max-width: 559px)"
                ? filterInMenu
                : false,
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    );

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps relationships and paths in the row at desk width", () => {
    stubWidth(false);
    renderToolbar();
    expect(screen.getByRole("button", { name: "Zeit" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Beziehungen" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Wege" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Anzeigen" })).toBeInTheDocument();
  });

  it("keeps the type filter in the row down to 560px and then in Verwalten", async () => {
    stubWidth(false, true);
    const props = renderToolbar();
    expect(screen.queryByRole("button", { name: "Anzeigen" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Verwalten" }));
    const menu = await screen.findByRole("menu", { name: "Verwalten" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Anzeigen" }));
    const submenu = await screen.findByRole("menu", { name: "Anzeigen" });
    fireEvent.click(within(submenu).getByRole("menuitemcheckbox", { name: "Ort" }));
    expect(props.onKindHiddenChange).toHaveBeenCalledWith("ort", true);
  });

  it("moves only the paths toggle into Verwalten and keeps the others in the row", async () => {
    stubWidth(true);
    const props = renderToolbar();
    expect(screen.getByRole("button", { name: "Zeit" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Beziehungen" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Wege" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Verwalten" }));
    const menu = await screen.findByRole("menu", { name: "Verwalten" });
    // Its own entries stay, the view controls follow directly -- no submenu to open first.
    expect(within(menu).getByRole("menuitem", { name: "JSON" })).toBeInTheDocument();
    expect(within(menu).queryByRole("menuitem", { name: "Ansicht" })).not.toBeInTheDocument();
    fireEvent.click(within(menu).getByRole("menuitemcheckbox", { name: "Wege" }));
    expect(props.onJourneyOverlayOpenChange).toHaveBeenCalledWith(true);
  });
});

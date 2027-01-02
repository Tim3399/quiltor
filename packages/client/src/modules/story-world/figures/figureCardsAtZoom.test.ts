import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getViewportForBounds } from "@xyflow/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cornerFit, type FitCard } from "../../graph";
import { cardsAtZoom, figureCardsAtZoom } from "./figureCardsAtZoom";
import { semanticZoomTier } from "./relationships";

const css = readFileSync(
  join(process.cwd(), "packages/client/src/modules/story-world/StoryGraph.css"),
  "utf8",
);
/** What the first rule with exactly this selector says. */
const rule = (selector: string) => css.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";
const pixels = (text: string, property: string) =>
  Number(text.match(new RegExp(`(?:^|\\s)${property}:\\s*(\\d+)px;`))?.[1]);

const at = { x: 40, y: 80, width: 1, height: 1 };
const box = (zoom: number, important = false) =>
  cardsAtZoom(false, () => 140).box({ ...at, data: { figure: { important } } }, zoom);

describe("the size of a figure's card at a zoom (T-684)", () => {
  it("is the stylesheet's in the detail tier", () => {
    for (const [selector, important] of [
      [".story-node", false],
      [".story-node.is-important", true],
    ] as const) {
      const { width, height } = box(1, important);
      expect([width, height]).toEqual([
        pixels(rule(selector), "width"),
        pixels(rule(selector), "height"),
      ]);
    }
  });

  it("is the compact card's, for favourites too, and grows on the board as the view shrinks", () => {
    expect(box(0.6)).toEqual({ x: 40, y: 80, width: 200, height: 68 });
    expect(box(0.6, true)).toEqual(box(0.6));
    expect(box(0.4).width).toBeCloseTo(245);
    expect(box(0.4).height).toBeCloseTo(81.25);
  });

  it("is the larger one for fingers, as the stylesheet draws it", () => {
    const touch = css.split("(pointer: coarse) {")[1];
    const marker = pixels(touch.split(".zoom-overview:not(.is-important) {")[1], "width");
    const fingers = cardsAtZoom(true, () => 60);
    expect(fingers.box(at, 0.25).height * 0.25).toBe(marker);
    expect(fingers.box(at, 0.4).height).toBe(45 / 0.4);
    expect(fingers.box(at, 1)).toEqual(box(1));
  });

  it("is a marker of the stylesheet's size on the screen in the overview", () => {
    const marker = pixels(rule(".story-node.zoom-overview:not(.is-important)"), "width");
    const pill = pixels(rule(".story-node.zoom-overview.is-important"), "max-width");
    const plain = box(0.25);
    expect([plain.width * 0.25, plain.height * 0.25]).toEqual([marker, marker]);
    // Scaled round the middle of the node, which stands at its corner.
    expect(plain.x + plain.width / 2).toBe(40 + marker / 2);
    expect(plain.y + plain.height / 2).toBe(80 + marker / 2);
    expect(box(0.25, true).width * 0.25).toBe(pill);
  });

  it("counts the names of the relationships only where they are drawn (F-393s7-2)", () => {
    const { labelled } = cardsAtZoom(false, () => 140);
    expect([0.2, 0.5, 1].map((zoom) => labelled?.(zoom))).toEqual([false, true, true]);
  });

  it("knows the zooms at which the tiers begin", () => {
    const { tiers } = cardsAtZoom(false, () => 140);
    expect(tiers[0]).toBe(0);
    for (const start of tiers.slice(1))
      expect(semanticZoomTier(start - 1e-6)).not.toBe(semanticZoomTier(start));
    expect(new Set(tiers.map(semanticZoomTier)).size).toBe(3);
  });
});

describe("the width of a favourite's pill (F-N4s5-3)", () => {
  const favourite = { id: "lumen", x: 0, y: 0, data: { figure: { important: true } } };
  const widthOf = (card: FitCard, canvas: HTMLElement | null) =>
    figureCardsAtZoom(canvas).box(card, 0.25).width * 0.25;
  afterEach(() => vi.restoreAllMocks());

  it("is the measured one in the overview", () => {
    expect(widthOf({ ...favourite, width: 66, height: 32 }, null)).toBe(66);
  });

  it("is measured on a copy of the card, which leaves no trace, in another tier", () => {
    const canvas = document.createElement("div");
    canvas.innerHTML =
      '<div class="react-flow__node" data-id="lumen"><div class="story-node zoom-compact is-important">Lumen</div></div>';
    const before = canvas.innerHTML;
    const measured: string[] = [];
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      measured.push(this.className);
      return 66;
    });
    expect(widthOf({ ...favourite, width: 200, height: 68 }, canvas)).toBe(66);
    expect(new Set(measured)).toEqual(new Set(["story-node is-important zoom-overview"]));
    expect(canvas.innerHTML).toBe(before);
  });

  it("looks the cards up once for all favourites (F-393s6-2)", () => {
    const canvas = document.createElement("div");
    const search = vi.spyOn(canvas, "querySelectorAll");
    const { box } = figureCardsAtZoom(canvas);
    for (const id of ["lumen", "mara"]) box({ ...favourite, id, width: 200, height: 68 }, 0.25);
    expect(search).toHaveBeenCalledOnce();
  });

  it("is the most a pill takes where the card is not there", () => {
    expect(widthOf({ ...favourite, width: 200, height: 68 }, null)).toBe(140);
  });
});

describe("the figure board's fit, pressed again and again (F-N4s5-1)", () => {
  const ZOOM = { min: 0.08, max: 2.2 };
  const PILL = 66;
  /** As wide and as high as the example world, with favourites at the edges. */
  const figures = [
    { id: "a", x: 0, y: 0, important: true },
    { id: "b", x: 420, y: 160 },
    { id: "c", x: 760, y: 330, important: true },
    { id: "d", x: 300, y: 690 },
    { id: "e", x: 1180, y: 480 },
    { id: "f", x: 1140, y: 674, important: true },
  ];

  type View = { x: number; y: number; zoom: number };
  /** The cards as React Flow has measured them in the view that is shown. */
  const shownIn = (zoom: number, touch: boolean): FitCard[] =>
    figures.map(({ id, x, y, important }) => {
      const data = { figure: { important } };
      const card = { id, x, y, width: 1, height: 1, data };
      const { width, height } = cardsAtZoom(touch, () => PILL).box(card, zoom);
      const scale = semanticZoomTier(zoom) === "overview" ? zoom : 1;
      return { ...card, width: width * scale, height: height * scale };
    });
  const press = (shown: number, size: { width: number; height: number }, touch: boolean): View => {
    const cards = shownIn(shown, touch);
    const minimap = touch
      ? null
      : { x: size.width - 216, y: size.height - 166, width: 202, height: 152 };
    const fit = cornerFit(
      cards,
      size,
      minimap,
      ZOOM,
      0.1,
      cardsAtZoom(touch, () => PILL),
    );
    const right = Math.max(...cards.map((card) => card.x + card.width));
    const bottom = Math.max(...cards.map((card) => card.y + card.height));
    const { width, height } = size;
    return getViewportForBounds(
      { x: 0, y: 0, width: right, height: bottom },
      width,
      height,
      fit.minZoom,
      fit.maxZoom,
      fit.padding,
    );
  };

  it.each([
    ["with the minimap", false],
    ["for fingers, without it", true],
  ])("gives one view on every canvas, whatever tier was shown before: %s", (_name, touch) => {
    const wrong: string[] = [];
    const tiers = new Set<string>();
    for (const width of [320, 390, 480, 700, 900, 1208, 1240, 1600]) {
      for (let height = 240; height <= 1000; height += 2) {
        const size = { width, height };
        // The first view of all comes from cards in their detail size.
        const views = [1, 0.5, 0.2].map((shown) => press(shown, size, touch));
        views.push(press(views[0].zoom, size, touch));
        tiers.add(semanticZoomTier(views[0].zoom));
        const [first] = views;
        const same = views.every(
          (view) =>
            view.zoom === first.zoom &&
            // React Flow takes paddings in whole pixels, so each view is up to one pixel off.
            Math.abs(view.x - first.x) < 2 &&
            Math.abs(view.y - first.y) < 2,
        );
        const said = views.map(({ zoom, x, y }) => `${zoom} at ${x}/${y}`);
        if (!same) wrong.push(`${width}x${height}: ${said.join(", ")}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(tiers).toEqual(new Set(["overview", "compact", "detail"]));
  });

  it("stays with the coarser tier where neither holds its own cards", () => {
    // 1208x572: the full cards fit at 0.66, below their tier, the names alone at 0.69.
    const { zoom } = press(1, { width: 1208, height: 572 }, false);
    expect(semanticZoomTier(zoom)).toBe("compact");
    expect(zoom).toBeGreaterThan(0.67);
  });
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { minimapFitPadding, minimapFitReserve } from "./minimapFit";

const client = join(process.cwd(), "packages/client/src");
const chrome = readFileSync(join(client, "modules/graph/GraphViewportChrome.css"), "utf8");
const tokens = readFileSync(join(client, "design/tokens.css"), "utf8");

const STEPPED_ASIDE = "(max-width: 719px), (pointer: coarse)";
const SMALL = "(max-width: 820px)";

/** The last value of a custom property in `css`, a space token resolved to its pixels. */
function pixels(css: string, property: string): number {
  const value = [...css.matchAll(new RegExp(`${property}:\\s*([^;]+);`, "g"))].at(-1)?.[1].trim();
  const token = value?.match(/^var\((--space-\d+)\)$/)?.[1];
  const resolved = token ? tokens.match(new RegExp(`${token}:\\s*([^;]+);`))?.[1] : value;
  expect(resolved, property).toMatch(/^[\d.]+(px)?$/);
  return Number.parseFloat(resolved ?? "");
}

/** The stylesheet up to its first media query, and the block of the query named. */
const base = chrome.slice(0, chrome.indexOf("@media"));
function media(query: string): string {
  const start = chrome.indexOf(`@media ${query} {`);
  expect(start, query).toBeGreaterThan(-1);
  const next = chrome.indexOf("@media", start + 1);
  return chrome.slice(start, next < 0 ? undefined : next);
}

/**
 * What the stylesheet makes the minimap cover, with the gap the other overlays keep. The block
 * size is the one on screen, as `--graph-edge-inspector-safe-bottom` uses it.
 */
function covered(css: string): number {
  return (
    pixels(css, "--graph-minimap-block-size") +
    pixels(base, "--graph-viewport-inset") +
    pixels(base, "--graph-overlay-gap")
  );
}

describe("the strip a fit keeps clear of the minimap (T-407)", () => {
  it("is what GraphViewportChrome.css gives the minimap on a wide window", () => {
    expect(minimapFitReserve(() => false)).toBe(covered(base));
  });

  it("is what it gives the smaller minimap up to 820px", () => {
    expect(minimapFitReserve((query) => query === SMALL)).toBe(covered(media(SMALL)));
  });

  it("names the block size on screen: React Flow's 150px, scaled", () => {
    for (const css of [base, media(SMALL)]) {
      expect(pixels(css, "--graph-minimap-block-size")).toBeCloseTo(
        150 * pixels(css, "--graph-minimap-scale"),
      );
    }
  });

  it("is nothing where the stylesheet hides the minimap", () => {
    expect(media(STEPPED_ASIDE)).toMatch(
      /\.react-flow__panel\.react-flow__minimap\s*\{\s*display:\s*none;/,
    );
    expect(minimapFitReserve((query) => query === STEPPED_ASIDE)).toBe(0);
    expect(minimapFitReserve(() => true)).toBe(0);
  });

  it("is the lower padding of a fit, which is even all round without a minimap", () => {
    expect(minimapFitPadding(174, 0.1)).toEqual({ x: 0.1, top: 0.1, bottom: "174px" });
    expect(minimapFitPadding(0, 0.1)).toBe(0.1);
  });
});

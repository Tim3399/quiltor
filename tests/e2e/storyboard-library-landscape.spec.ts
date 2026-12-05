import type { Page } from "@playwright/test";
import { mockExampleWorld } from "./support/example-world";
import { expect, test } from "./support/world-fixture";

/**
 * T-449: on a phone on its side the storyboard's element library is a sheet over the whole map
 * (flat landscape, up to 820x520). It used to open at the start and hid the board and its dock;
 * now it begins closed there, and everywhere else it begins open as before.
 */

const TOGGLE = "Elementbibliothek ein-/ausblenden";

async function openStoryboard(page: Page, theme: "light" | "dark" = "light") {
  await page.addInitScript((selected) => {
    localStorage.setItem("quiltor-theme", selected);
    localStorage.setItem("quiltor-interface-language", "de");
  }, theme);
  await mockExampleWorld(page, { include: ["base", "edge"] });
  await page.goto("/?world=example-world");
  await page.getByRole("button", { name: "Storyboard", exact: true }).click();
  await expect(page.locator(".react-flow__pane")).toBeVisible();
  await page.waitForTimeout(500);
}

const library = (page: Page) => page.getByRole("complementary", { name: "Elementbibliothek" });

/** Share of a grid over the map where the map itself, not a sheet over it, is what is hit. */
async function reachableShare(page: Page) {
  return page.evaluate(() => {
    const pane = document.querySelector(".react-flow__pane")?.getBoundingClientRect();
    const flow = document.querySelector(".react-flow");
    if (!pane || !flow) return 0;
    let hit = 0;
    let total = 0;
    for (let fy = 0.05; fy < 1; fy += 0.1) {
      for (let fx = 0.05; fx < 1; fx += 0.1) {
        const x = pane.left + pane.width * fx;
        const y = pane.top + pane.height * fy;
        if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) continue;
        total++;
        const el = document.elementFromPoint(x, y);
        if (el && flow.contains(el) && !el.closest(".react-flow__controls")) hit++;
      }
    }
    return total ? hit / total : 0;
  });
}

async function dockReached(page: Page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>(".react-flow__controls button")).map((b) => {
      const r = b.getBoundingClientRect();
      const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return el === b || b.contains(el);
    }),
  );
}

for (const [width, height] of [
  [667, 320],
  [740, 360],
  [820, 520],
] as const) {
  test.describe(`On a ${width}x${height} touch screen on its side`, () => {
    test.use({ viewport: { width, height }, hasTouch: true });

    for (const theme of ["light", "dark"] as const) {
      test(`the library begins closed, the map and its dock are free, and the button opens it (${theme})`, async ({
        page,
      }, testInfo) => {
        await openStoryboard(page, theme);
        await expect(library(page)).toHaveCount(0);
        expect(await reachableShare(page), "the map is reachable").toBeGreaterThanOrEqual(0.7);
        expect(await dockReached(page)).toEqual([true, true, true, true, true]);
        await page.screenshot({
          path: testInfo.outputPath(`storyboard-${width}x${height}-${theme}-closed.png`),
        });

        // The author's own choice: she opens it, and it stays open.
        await page.getByRole("button", { name: TOGGLE }).tap();
        await expect(library(page)).toBeVisible();
        await page.waitForTimeout(800);
        await expect(library(page)).toBeVisible();
        await page.screenshot({
          path: testInfo.outputPath(`storyboard-${width}x${height}-${theme}-open.png`),
        });
        await page.getByRole("button", { name: TOGGLE }).tap();
        await expect(library(page)).toHaveCount(0);
      });
    }
  });
}

/** F-449-1: turning the phone after entering the board. The start state is read once; turning
 *  must not put the library back over the whole map unless the author chose it herself. */
test.describe("Turning the phone in the storyboard", () => {
  test.use({ hasTouch: true });

  test("standing to lying closes a library she did not choose", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await openStoryboard(page);
    await expect(library(page)).toBeVisible();
    await page.setViewportSize({ width: 740, height: 360 });
    await expect(library(page)).toHaveCount(0);
    expect(await dockReached(page)).toEqual([true, true, true, true, true]);
  });

  test("a library she opened herself stays open when the phone is turned", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await openStoryboard(page);
    await page.getByRole("button", { name: TOGGLE }).tap();
    await expect(library(page)).toHaveCount(0);
    await page.getByRole("button", { name: TOGGLE }).tap();
    await expect(library(page)).toBeVisible();
    await page.setViewportSize({ width: 740, height: 360 });
    await page.waitForTimeout(500);
    await expect(library(page)).toBeVisible();
  });

  test("lying to standing does not open it again", async ({ page }) => {
    await page.setViewportSize({ width: 740, height: 360 });
    await openStoryboard(page);
    await expect(library(page)).toHaveCount(0);
    await page.setViewportSize({ width: 360, height: 740 });
    await page.waitForTimeout(500);
    await expect(library(page)).toHaveCount(0);
  });
});

test.describe("The limit lies at 820x520", () => {
  test.use({ hasTouch: true });

  for (const [width, height, closed] of [
    [820, 520, true],
    [821, 520, false],
    [820, 521, false],
    [667, 521, false],
  ] as const) {
    test(`${width}x${height}: the library begins ${closed ? "closed" : "open"}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });
      await openStoryboard(page);
      await expect(library(page)).toHaveCount(closed ? 0 : 1);
    });
  }
});

test.describe("Where the library does not hide the whole map it begins open as before", () => {
  test.use({ hasTouch: true });

  for (const [width, height] of [
    [844, 390], // beside the map, a column of its own
    [768, 1024], // tablet
    [1280, 800], // desktop
    [390, 844], // phone upright, a sheet over part of the map
  ] as const) {
    test(`${width}x${height}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await openStoryboard(page);
      await expect(library(page)).toBeVisible();
    });
  }

  test("844x390: the map is reachable beside the open library", async ({ page }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    await openStoryboard(page);
    await expect(library(page)).toBeVisible();
    expect(await reachableShare(page)).toBeGreaterThanOrEqual(0.7);
    expect(await dockReached(page)).toEqual([true, true, true, true, true]);
  });
});

import type { Page } from "@playwright/test";
import { mockExampleWorld } from "./support/example-world";
import { openToolbarOverflow } from "./support/toolbar-overflow";
import { createTestWorld, expect, test } from "./support/world-fixture";

/**
 * T-449, D-385: up to 820px wide the storyboard's element library is a sheet over the map. Up to
 * 980px high it hides at least one button of the map's dock, and up to 520px high it takes the
 * whole map. It used to open at the start and hid the board; now it begins closed there, whether
 * the phone lies or stands, and the toolbar's button opens it. Everywhere else it begins open as
 * before. An empty storyboard keeps it open: the library is where the first card comes from.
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

/** A world whose storyboard has no card yet. */
async function openEmptyStoryboard(page: Page) {
  const world = await createTestWorld(page, `Leeres Storyboard ${crypto.randomUUID()}`);
  await page.goto(`/?world=${world.id}`);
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

for (const [width, height, how] of [
  [667, 320, "on its side"],
  [740, 360, "on its side"],
  [820, 520, "on its side"],
  [360, 640, "standing"],
  [360, 740, "standing"],
  [390, 844, "standing"],
  [768, 900, "a small tablet standing"],
] as const) {
  test.describe(`On a ${width}x${height} touch screen, ${how}`, () => {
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
 *  must not put the library back over the board unless the author chose it herself. */
test.describe("Turning the phone in the storyboard", () => {
  test.use({ hasTouch: true });

  test("a window that becomes low closes a library she did not choose", async ({ page }) => {
    // High enough for the library to begin open (the tall end of a tablet's range).
    await page.setViewportSize({ width: 600, height: 1000 });
    await openStoryboard(page);
    await expect(library(page)).toBeVisible();
    await page.setViewportSize({ width: 740, height: 360 });
    await expect(library(page)).toHaveCount(0);
    expect(await dockReached(page)).toEqual([true, true, true, true, true]);
  });

  test("a library she opened herself stays open when the phone is turned", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await openStoryboard(page);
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

  test("an empty storyboard keeps it open when the window becomes low", async ({ page }) => {
    await page.setViewportSize({ width: 600, height: 1000 });
    await openEmptyStoryboard(page);
    await expect(library(page)).toBeVisible();
    await page.setViewportSize({ width: 740, height: 360 });
    await page.waitForTimeout(500);
    await expect(library(page)).toBeVisible();
  });
});

/** F-449-2: the start state was read for the first board. Another board is judged by the same
 *  rule: an empty one keeps the library open, one with cards closes it, her own choice stays. */
test.describe("Changing the board in the storyboard", () => {
  test.use({ hasTouch: true });

  test("an empty board opens the library, the board with cards closes it again", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openStoryboard(page);
    await expect(library(page)).toHaveCount(0);

    await openToolbarOverflow(page, "Storyboard-Werkzeuge", "Storyboard hinzufügen");
    await expect(page.getByRole("combobox", { name: "Storyboard auswählen" })).toContainText(
      "Neues Storyboard",
    );
    await expect(library(page)).toBeVisible();

    await page.getByRole("combobox", { name: "Storyboard auswählen" }).click();
    await page.getByRole("option", { name: "Der Weg durch den Nebel", exact: true }).click();
    await expect(library(page)).toHaveCount(0);
  });

  /** F-466-1: at 768x1024 the library hides nothing and begins open; placing a card closes it
   *  (the window is narrow). A change to a board with cards must not open it again. */
  test("what placing a card closed stays closed over a change to a board with cards", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 768, height: 1024 });
    await openStoryboard(page);
    await expect(library(page)).toBeVisible();
    await library(page)
      .getByRole("button", { name: "Leere Notiz auf dem Storyboard platzieren" })
      .tap();
    await expect(library(page)).toHaveCount(0);

    await page.getByRole("combobox", { name: "Storyboard auswählen" }).click();
    await page.getByRole("option", { name: "Die Überfahrt", exact: true }).click();
    await expect(page.getByRole("combobox", { name: "Storyboard auswählen" })).toContainText(
      "Die Überfahrt",
    );
    await page.waitForTimeout(500);
    await expect(library(page)).toHaveCount(0);

    // An empty board still opens it: the library is where the first card comes from.
    await openToolbarOverflow(page, "Storyboard-Werkzeuge", "Storyboard hinzufügen");
    await expect(library(page)).toBeVisible();
  });

  test("a library she opened herself stays over a change of board", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openStoryboard(page);
    await page.getByRole("button", { name: TOGGLE }).tap();
    await expect(library(page)).toBeVisible();
    await page.getByRole("combobox", { name: "Storyboard auswählen" }).click();
    await page.getByRole("option", { name: "Die Überfahrt", exact: true }).click();
    await expect(library(page)).toBeVisible();
  });
});

test.describe("An empty storyboard begins with the library open", () => {
  test.use({ hasTouch: true });

  for (const [width, height] of [
    [390, 844], // standing
    [667, 320], // on its side
  ] as const) {
    test(`${width}x${height}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await openEmptyStoryboard(page);
      await expect(library(page)).toBeVisible();
    });
  }
});

test.describe("The limit lies at 820x980", () => {
  test.use({ hasTouch: true });

  for (const [width, height, closed] of [
    [820, 980, true],
    [821, 980, false],
    [820, 981, false],
    [667, 981, false],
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

test.describe("Where the library hides nothing it begins open as before", () => {
  test.use({ hasTouch: true });

  for (const [width, height] of [
    [844, 390], // beside the map, a column of its own
    [768, 1024], // tablet: the sheet ends above the dock
    [1280, 800], // desktop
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

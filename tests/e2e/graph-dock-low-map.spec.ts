import type { Page } from "@playwright/test";
import { mockExampleWorld } from "./support/example-world";
import { presetGermanInterface } from "./support/interface";
import { expect, test } from "./support/world-fixture";

/**
 * D-859: on a phone the navigation dock of the canvases (zoom out, zoom in, fit, lock,
 * overview) lies along the longer side: a row at the bottom of an upright canvas, a tower at
 * the left of a wide one. D-358: a tower needs its height; on a lower canvas its top buttons
 * lay under the docked timeline strip and could not be tapped, so it lies on its side there
 * too. Every board shares the dock (figures, places, storyboard), so the rule is the dock's
 * own and holds on all three.
 */

type Phone = { name: string; width: number; height: number; touch: boolean };

const SCREENS: Phone[] = [
  { name: "320x640", width: 320, height: 640, touch: true },
  { name: "360x640", width: 360, height: 640, touch: true },
  { name: "360x740", width: 360, height: 740, touch: true },
  { name: "390x844", width: 390, height: 844, touch: true },
  { name: "tablet 768x1024", width: 768, height: 1024, touch: true },
  { name: "desktop 1280x800", width: 1280, height: 800, touch: false },
];

async function openBoard(page: Page, board: "Figuren" | "Orte" | "Storyboard", theme = "light") {
  await presetGermanInterface(page, theme);
  const world = await mockExampleWorld(page, { include: ["base", "edge"] });
  await page.goto("/?world=example-world");
  await page.getByRole("button", { name: board, exact: true }).click();
  await expect(page.locator(".react-flow__controls")).toBeVisible();
  await page.waitForTimeout(500);
  return world;
}

/** Every button of the dock: is its centre really it, and where does the dock lie. */
async function dock(page: Page) {
  return page.evaluate(() => {
    const panel = document.querySelector<HTMLElement>(".react-flow__controls");
    if (!panel) return null;
    const rect = (el: Element | null) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    };
    const buttons = Array.from(panel.querySelectorAll<HTMLElement>("button")).map((button) => {
      const r = button.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        label: button.getAttribute("aria-label") ?? "",
        disabled: (button as HTMLButtonElement).disabled,
        reached: hit === button || button.contains(hit),
        width: Math.round(r.width),
        height: Math.round(r.height),
        top: r.top,
        bottom: r.bottom,
      };
    });
    const pane = document.querySelector(".react-flow__pane")?.getBoundingClientRect();
    const strip = document.querySelector(".timeline-strip")?.getBoundingClientRect();
    return {
      direction: getComputedStyle(panel).flexDirection,
      panel: rect(panel),
      buttons,
      // The map that is really left: the pane below a docked strip.
      mapTop: Math.max(pane?.top ?? 0, strip?.bottom ?? 0),
      mapBottom: pane?.bottom ?? window.innerHeight,
      attribution: rect(document.querySelector(".react-flow__attribution")),
      minimap: rect(document.querySelector(".react-flow__minimap")),
      order: buttons.map((b) => b.label),
    };
  });
}

function overlaps(
  a: { left: number; right: number; top: number; bottom: number } | null,
  b: typeof a,
) {
  return !!a && !!b && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

async function expectDockFree(page: Page, where: string) {
  const d = await dock(page);
  expect(d, `${where}: no dock`).not.toBeNull();
  if (!d?.panel) return;
  const info = `${where}: ${JSON.stringify({ ...d, buttons: d.buttons.map((b) => `${b.label}:${b.reached}`) })}`;
  expect(d.buttons.length, `five buttons, ${info}`).toBe(5);
  for (const button of d.buttons) {
    if (button.disabled) {
      // A disabled button takes no pointer events, so the hit test cannot tell; where it lies
      // can: wholly on the map, not under the strip (F-409-4).
      expect(
        button.top >= d.mapTop - 0.5 && button.bottom <= d.mapBottom + 0.5,
        `${button.label} (disabled) lies outside the map, ${info}`,
      ).toBe(true);
    } else {
      expect(button.reached, `${button.label} is covered, ${info}`).toBe(true);
    }
  }
  // Nothing under the timeline strip or the page edge, nothing on the attribution or minimap.
  expect(d.panel.top, `dock under the strip, ${info}`).toBeGreaterThanOrEqual(d.mapTop - 0.5);
  expect(d.panel.bottom, `dock below the map, ${info}`).toBeLessThanOrEqual(d.mapBottom + 0.5);
  expect(d.panel.right, `dock beyond the right edge, ${info}`).toBeLessThanOrEqual(
    page.viewportSize()?.width ?? 0,
  );
  expect(overlaps(d.panel, d.attribution), `dock on "React Flow", ${info}`).toBe(false);
  expect(overlaps(d.panel, d.minimap), `dock on the minimap, ${info}`).toBe(false);
}

/** A real tap (click on a mouse screen) on every enabled button: Playwright checks that the
 *  button, not something over it, receives it. The zoom is read back from the viewport. */
async function tapEveryButton(page: Page, touch: boolean) {
  const buttons = page.locator(".react-flow__controls button");
  const count = await buttons.count();
  for (let i = 0; i < count; i++) {
    const button = buttons.nth(i);
    if (await button.isDisabled()) continue;
    const label = (await button.getAttribute("aria-label")) ?? `#${i}`;
    // The lock ("Anordnen sperren" / "Anordnen freigeben") and the overview toggle change
    // state; tap them twice to leave things as found.
    const twice = /^Anordnen (sperren|freigeben)$|Übersichtskarte/.test(label);
    // A covered button fails by this limit; a slow machine needs seconds until the board rests.
    const limit = { timeout: 20_000 };
    for (let n = 0; n < (twice ? 2 : 1); n++) {
      if (touch) await button.tap(limit);
      else await button.click(limit);
    }
  }
  // As found: the arrangement is not left locked, the overview toggle not flipped.
  await expect(page.getByRole("button", { name: "Anordnen sperren" })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
}

for (const screen of SCREENS) {
  test.describe(`The dock on ${screen.name}`, () => {
    test.use({
      viewport: { width: screen.width, height: screen.height },
      hasTouch: screen.touch,
      isMobile: screen.touch && screen.width < 700,
    });

    for (const theme of screen.name === "360x640" || screen.name === "320x640"
      ? (["light", "dark"] as const)
      : (["light"] as const)) {
      test(`stays reachable with a moment chosen, without one and with the strip closed (${theme})`, async ({
        page,
      }, testInfo) => {
        const world = await openBoard(page, "Figuren", theme);
        const strip = page.locator(".timeline-strip");
        await expect(strip).toBeVisible();
        const shot = async (state: string) =>
          page.screenshot({
            path: testInfo.outputPath(
              `dock-${screen.name.replace(/ /g, "-")}-${theme}-${state}.png`,
            ),
          });

        await expectDockFree(page, "strip open, nothing chosen");
        await tapEveryButton(page, screen.touch);
        await shot("open");

        const moment = strip.getByRole("button", { name: world.text("moment.t3.title") });
        if (screen.touch) await moment.tap();
        else await moment.click();
        await expect(strip).toHaveClass(/has-moment/);
        await page.waitForTimeout(400);
        await expectDockFree(page, "strip open, moment chosen");
        await tapEveryButton(page, screen.touch);
        await shot("chosen");

        // Closed: the clock button of the toolbar, which the strip's own heading mirrors.
        await page.getByRole("button", { name: /^Zeit(?: (?:ein|aus)blenden)?$/ }).click();
        await expect(strip).toHaveCount(0);
        await page.waitForTimeout(300);
        await expectDockFree(page, "strip closed");
        await tapEveryButton(page, screen.touch);
      });
    }
  });
}

test.describe("The dock on the other boards of a phone lying on its side", () => {
  // 667x320: the map of every board is lower than the tower, and no strip is involved.
  test.use({ viewport: { width: 667, height: 320 }, hasTouch: true, isMobile: true });

  for (const board of ["Figuren", "Orte", "Storyboard"] as const) {
    test(`${board}: all five buttons can be tapped`, async ({ page }, testInfo) => {
      await openBoard(page, board);
      if (board === "Storyboard") {
        // The element library is its own panel and not the dock's business. On a phone on its
        // side it begins closed (T-449); where it is open, put it away to look at the dock.
        const sheet = page.getByRole("complementary", { name: "Elementbibliothek" });
        if (await sheet.isVisible()) {
          await page.getByRole("button", { name: "Elementbibliothek ein-/ausblenden" }).tap();
        }
        await expect(sheet).toHaveCount(0);
      }
      await expectDockFree(page, `${board} landscape`);
      await tapEveryButton(page, true);
      await page.screenshot({ path: testInfo.outputPath(`dock-landscape-${board}.png`) });
    });
  }
});

test.describe("The map-edge hint on an upright phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("stands above the dock and leaves all five buttons free", async ({ page }) => {
    const world = await openBoard(page, "Orte");
    const city = world.text("el.nordhafen.name");
    // On a phone a selected place opens its sheet, and the sheet offers to open it.
    await page.locator('.react-flow__node[data-id="nordhafen"]').click();
    await page
      .getByRole("button", { name: `${city} öffnen`, exact: true })
      .last()
      .click();
    await expect(page.locator(".place-level-trail")).toContainText(city);
    await page.waitForTimeout(500);
    const hint = page.locator(".place-map-edge-hint");
    const out = page.locator(".react-flow__controls-zoomout");
    // The held map opens on its smallest zoom: nearer first, so that going out arrives there.
    const into = page.locator(".react-flow__controls-zoomin");
    await into.tap();
    await into.tap();
    await expect(out).toBeEnabled();
    for (let step = 0; step < 20 && !(await hint.isVisible()); step += 1) {
      if (await out.isDisabled()) break;
      await out.tap();
      await page.waitForTimeout(300);
    }
    await expect(hint).toBeVisible();
    await expectDockFree(page, "with the map-edge hint");
  });
});

test.describe("The dock keeps its order, size and names when it stands as a tower", () => {
  test.use({ viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true });

  /** The canvas at a height of its own; the screen is 360 wide, so below that it is wide. */
  const measure = (page: Page, height: number) =>
    page.evaluate((h) => {
      const flow = document.querySelector<HTMLElement>(".graph-viewport-surface .react-flow");
      const surface = document.querySelector<HTMLElement>(".graph-viewport-surface");
      if (!flow || !surface) return null;
      surface.style.height = `${h}px`;
      surface.style.flex = "none";
      const panel = document.querySelector<HTMLElement>(".react-flow__controls");
      return {
        direction: panel ? getComputedStyle(panel).flexDirection : null,
        height: panel ? panel.getBoundingClientRect().height : 0,
        inset: Number.parseFloat(
          getComputedStyle(surface).getPropertyValue("--graph-viewport-inset"),
        ),
        insetPx: (() => {
          const probe = document.createElement("div");
          probe.style.height = getComputedStyle(surface).getPropertyValue("--graph-viewport-inset");
          surface.appendChild(probe);
          const px = probe.getBoundingClientRect().height;
          probe.remove();
          return px;
        })(),
      };
    }, height);

  test("same five buttons in the same order, 44px each, tab order unchanged", async ({ page }) => {
    await openBoard(page, "Figuren");
    await page.getByRole("button", { name: /^Zeit(?: (?:ein|aus)blenden)?$/ }).click();
    const upright = await dock(page);
    await measure(page, 320);
    await page.waitForTimeout(300);
    const wide = await dock(page);
    expect(upright?.direction).toBe("row");
    expect(wide?.direction).toBe("column");
    expect(wide?.order).toEqual(upright?.order);
    for (const button of [...(upright?.buttons ?? []), ...(wide?.buttons ?? [])]) {
      expect(button.width, button.label).toBe(44);
      expect(button.height, button.label).toBe(44);
    }
    // The DOM order is the tab order; standing as a tower does not reorder it.
    const dom = await page.evaluate(() =>
      Array.from(document.querySelectorAll(".react-flow__controls button")).map((b) =>
        b.getAttribute("aria-label"),
      ),
    );
    expect(dom).toEqual(wide?.order);
  });

  test("a wide canvas holds the tower down to its height plus the inset under it", async ({
    page,
  }) => {
    await openBoard(page, "Figuren");
    // Close the strip so the map is as tall as the screen allows, then size the canvas by hand.
    await page.getByRole("button", { name: /^Zeit(?: (?:ein|aus)blenden)?$/ }).click();
    expect((await measure(page, 500))?.direction, "an upright canvas").toBe("row");
    const stands = await measure(page, 320);
    expect(stands?.direction).toBe("column");
    const tower = stands?.height ?? 0;
    const limit = tower + (stands?.insetPx ?? 0);
    expect(tower).toBeGreaterThan(200);
    const above = await measure(page, Math.ceil(limit) + 1);
    expect(above?.direction, `just above ${limit}px the dock stands`).toBe("column");
    const below = await measure(page, Math.floor(limit) - 1);
    expect(below?.direction, `just below ${limit}px the dock lies`).toBe("row");
  });
});

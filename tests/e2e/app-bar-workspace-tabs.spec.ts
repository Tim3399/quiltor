import type { Page } from "@playwright/test";
import { DICTIONARIES } from "../world/index.mjs";
import { fulfillRevisionConflict } from "./support/application-api";
import { mockExampleWorld } from "./support/example-world";
import { expect, test } from "./support/transient-network";

/*
 * The workspace tabs are the last thing in the app bar to give way (F-R2-1). Between the
 * breakpoint that hides the action labels and the width where everything fits, a long world
 * name and the "saved a minute ago" status once squeezed the five tabs down to "T…", "Fi…".
 * The name, the status and the action labels must give way first.
 */

const WORKSPACES = ["Text", "Figuren", "Timeline", "Orte", "Storyboard"] as const;

async function openLongNamedWorld(page: Page, width: number, { conflict = false } = {}) {
  await page.clock.install({ time: new Date("2026-01-01T10:00:00") });
  await page.setViewportSize({ width, height: 800 });
  await page.addInitScript(() => {
    localStorage.setItem("quiltor-theme", "light");
    localStorage.setItem("quiltor-interface-language", "de");
  });
  // The test world under its long name, as in the walk-through.
  await mockExampleWorld(page, {
    include: ["base", "edge"],
    world: {
      id: "example-world",
      title: DICTIONARIES.de["x.world.long-title"],
      backupUrl: "",
      updated: "2026-01-12T09:30:00Z",
    },
  });
  if (conflict) {
    // A second tab has saved the chapter meanwhile (T-421): this tab's save is refused.
    await page.route("**/api/manuscript*", (route) =>
      route.request().method() === "GET" ? route.fallback() : fulfillRevisionConflict(route, 1, 2),
    );
  }
  await page.goto("/?world=example-world");
  await expect(page.getByRole("toolbar", { name: "Manuskript" })).toBeVisible();
  // One edit, saved, and a minute later the status says when.
  await page.getByLabel("Kapiteltext").click();
  await page.keyboard.type(" ");
  const status = page.locator(".app-save-status");
  // The autosave waits a moment before it writes.
  if (conflict) {
    await page.clock.runFor(5_000);
    await expect(status).toHaveAttribute("data-phase", "error", { timeout: 15_000 });
    return;
  }
  await page.clock.runFor(5_000);
  await expect(status).toHaveAttribute("data-phase", "saved", { timeout: 15_000 });
  await expect(async () => {
    await page.clock.runFor(30_000);
    await expect(status).toHaveText("Gespeichert · vor 1 Min.", { timeout: 500 });
  }).toPass({ timeout: 20_000 });
}

async function expectTabsWholeAndContained(page: Page, width: number) {
  const bar = page.locator(".app-bar");
  for (const name of WORKSPACES) {
    const tab = bar.getByRole("button", { name, exact: true });
    await expect(tab).toBeVisible();
    const fit = await tab.evaluate((button) => {
      const parts = [button, ...button.querySelectorAll<HTMLElement>("*")];
      return parts.every((part) => part.scrollWidth <= part.clientWidth);
    });
    expect(fit, `the tab "${name}" shows its whole label at ${width} px`).toBe(true);
  }
  const contained = await bar.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return [...element.querySelectorAll<HTMLElement>("button, [role=status], [role=alert]")].every(
      (child) => {
        const rect = child.getBoundingClientRect();
        return rect.width === 0 || (rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5);
      },
    );
  });
  expect(contained, `nothing runs out of the app bar at ${width} px`).toBe(true);
}

for (const width of [1051, 1100, 1140, 1180, 1240]) {
  test(`App bar at ${width} px: the five workspace tabs keep their whole label`, async ({
    page,
  }) => {
    await openLongNamedWorld(page, width);
    await expectTabsWholeAndContained(page, width);
  });
}

for (const width of [1100, 1140, 1180, 1240]) {
  test(`App bar at ${width} px: a save conflict keeps the tabs whole and its explanation in reach`, async ({
    page,
  }) => {
    await openLongNamedWorld(page, width, { conflict: true });
    await expectTabsWholeAndContained(page, width);
    // The bar may cut the label short; the explanation stays reachable by pointer (A6a).
    const state = page.locator(".app-save-status .save-status-component__state");
    await expect(state).toHaveAttribute(
      "title",
      "Nicht gespeichert\nDie gespeicherte Fassung hat sich geändert. Bewahre deinen Entwurf auf und vergleiche ihn mit der gespeicherten Fassung.",
    );
  });
}

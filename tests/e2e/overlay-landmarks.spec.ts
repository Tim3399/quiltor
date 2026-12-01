import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { createTestWorld, expect, test } from "./support/world-fixture";

// T-452: a header or footer inside a dialog is a page-wide banner or contentinfo to assistive
// technology, because role="dialog" is no sectioning element. The app bar and the status bar
// are the only ones a page may have.

const viewports = {
  phone: { width: 390, height: 844 },
  desktop: { width: 1440, height: 900 },
} as const;

const landmarkRules = [
  "landmark-no-duplicate-banner",
  "landmark-no-duplicate-contentinfo",
  "landmark-banner-is-top-level",
  "landmark-contentinfo-is-top-level",
];

async function menu(page: Page, item: string) {
  await page.getByRole("button", { name: "Mehr", exact: true }).click();
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}

const overlays: Record<string, (page: Page) => Promise<void>> = {
  assistant: async (page) => {
    await page.getByRole("button", { name: "Lokalen Assistenten öffnen" }).click();
    await expect(page.locator(".assistant-drawer > footer")).toBeVisible();
  },
  sheet: async (page) => {
    await menu(page, "Versionen & Sicherungen");
    await expect(page.locator(".ui-sheet__header")).toBeVisible();
  },
  dialog: async (page) => {
    await page.getByRole("button", { name: "Suche öffnen" }).click();
    await expect(page.locator(".ui-dialog__header")).toBeVisible();
  },
};

async function expectNoLandmarkViolations(page: Page) {
  const results = await new AxeBuilder({ page }).withRules(landmarkRules).analyze();
  expect(
    results.violations.map((violation) => [
      violation.id,
      violation.nodes.map((node) => node.target.join(" ")),
    ]),
  ).toEqual([]);
}

for (const [viewportName, viewport] of Object.entries(viewports)) {
  for (const theme of ["light", "dark"] as const) {
    for (const [name, open] of Object.entries(overlays)) {
      test(`The ${name} adds no page landmark on ${viewportName} in ${theme} mode`, async ({
        page,
      }) => {
        await page.setViewportSize(viewport);
        const world = await createTestWorld(page, `Landmarken ${crypto.randomUUID()}`);
        await page.addInitScript(
          (selected) => localStorage.setItem("quiltor-theme", selected),
          theme,
        );
        await page.goto(`/?world=${world.id}`);
        await expect(page.getByRole("banner")).toHaveCount(1);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await open(page);
        await expectNoLandmarkViolations(page);
      });
    }
  }

  test(`The new world sheet adds no page landmark on ${viewportName}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/");
    await page.getByRole("button", { name: "Neue Welt" }).first().click();
    await expect(page.locator(".world-create-header")).toBeVisible();
    // The world list has no banner of its own, so a duplicate rule alone would miss this one.
    await expect(page.getByRole("banner")).toHaveCount(0);
    await expectNoLandmarkViolations(page);
  });
}

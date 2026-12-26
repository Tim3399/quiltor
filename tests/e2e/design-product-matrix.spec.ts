import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./support/transient-network";
import { mockExampleWorld } from "./support/example-world";
import { hitSizes } from "./support/hit-area";
import { waitForPlacesCanvasToStandStill } from "./support/places-canvas";

const auditViewports = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "laptop", width: 1024, height: 768 },
  { name: "narrow", width: 720, height: 800 },
  { name: "touch", width: 390, height: 844 },
] as const;

const auditThemes = ["light", "dark"] as const;
const axeTags = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

/** The test world under the audit's own world id, so the matrix keeps one address for it. */
async function mockAuditWorld(page: Page) {
  await mockExampleWorld(page, {
    version: "design-product-matrix",
    world: {
      id: "design-product-matrix",
      title: "Design-Auditwelt",
      backupUrl: "",
      updated: "2026-08-26T10:00:00Z",
    },
    assistant: { reason: "Design-Produktmatrix", chunks: 3 },
  });
}

async function expectNoDocumentOverflow(page: Page, label: string) {
  const geometry = await page.evaluate(() => {
    const root = document.documentElement;
    return {
      clientWidth: root.clientWidth,
      scrollWidth: Math.max(root.scrollWidth, document.body?.scrollWidth ?? 0),
    };
  });
  expect(geometry.scrollWidth, `${label} widens the document`).toBeLessThanOrEqual(
    geometry.clientWidth + 1,
  );
}

/** Every control takes a pointer on at least `minimum` px each way, measured by hit test
 * (support/hit-area.ts). 44px on the 390px touch viewport, 24px elsewhere (WCAG 2.2 AA 2.5.8). */
async function expectTouchTargets(page: Page, label: string, minimum: number) {
  const selector = [
    "a[href]:visible",
    "button:visible",
    "input:visible",
    "select:visible",
    "textarea:visible",
    "summary:visible",
    '[role="button"]:visible',
    '[role="link"]:visible',
    '[role="radio"]:visible',
  ].join(", ");
  const sizes = await hitSizes(page.locator(selector), minimum);
  const undersized = sizes
    .filter(({ width, height }) => width + 0.5 < minimum || height + 0.5 < minimum)
    .map((size) => `${size.label} ${Math.round(size.width)}x${Math.round(size.height)}`);
  expect(undersized, `${label} contains visible hit areas smaller than ${minimum}px`).toEqual([]);
}

/** The places canvas zoomed out as far as its cards still carry commands (from 0.34 on). A
 * card's commands are drawn inside that canvas and shrink with it; their hit areas must not. */
async function expectZoomedOutPlaces(page: Page, label: string) {
  const zoom = () =>
    page
      .locator(".place-node-shell")
      .first()
      .evaluate((shell) => Number(getComputedStyle(shell).getPropertyValue("--place-card-zoom")));
  const zoomOut = page.locator(".places-workspace .react-flow__controls-zoomout");
  for (let step = 0; step < 12; step += 1) {
    const before = await zoom();
    if (before / 1.2 < 0.34 || !(await zoomOut.isEnabled())) break;
    await zoomOut.click();
    await expect
      .poll(zoom, { message: `${label}: the canvas did not zoom out` })
      .toBeLessThan(before);
  }
  expect(await zoom(), `${label}: the canvas is not zoomed out`).toBeLessThan(0.7);
  await expect(page.locator(".place-node__enter:visible").first()).toBeAttached();
  await waitForPlacesCanvasToStandStill(page);
  await expectTouchTargets(page, label, 24);
}

async function expectWorkspaceContract(
  page: Page,
  marker: Locator,
  label: string,
  pageErrors: Error[],
  minimumTarget: number,
) {
  await expect(marker, `${label}: core content is not visible`).toBeVisible();
  await expect(
    page.locator("main.app-workspace"),
    `${label}: app main region is not visible`,
  ).toBeVisible();
  await expectNoDocumentOverflow(page, label);
  const results = await new AxeBuilder({ page }).withTags(axeTags).analyze();
  expect(results.violations, `${label}: Axe A/AA`).toEqual([]);
  await expectTouchTargets(page, label, minimumTarget);
  expect(
    pageErrors.splice(0).map((error) => error.stack ?? error.message),
    `${label}: unerwarteter pageerror`,
  ).toEqual([]);
}

test("The product matrix holds the theme, viewport, layout, touch and a11y contracts", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "The product matrix sets every audit viewport itself and only needs one run.",
  );
  test.setTimeout(180_000);

  const pageErrors: Error[] = [];
  page.on("pageerror", (error) => pageErrors.push(error));
  await mockAuditWorld(page);
  await page.goto("/");

  for (const theme of auditThemes) {
    for (const viewport of auditViewports) {
      const scenario = `${theme} ${viewport.width}x${viewport.height}`;
      await test.step(scenario, async () => {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await page.evaluate((selectedTheme) => {
          localStorage.setItem("quiltor-theme", selectedTheme);
          localStorage.setItem("quiltor-interface-language", "de");
        }, theme);
        await page.goto("/?world=design-product-matrix");
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);

        const minimumTarget = viewport.name === "touch" ? 44 : 24;
        await test.step("Manuscript", async () => {
          await expectWorkspaceContract(
            page,
            page.getByLabel("Kapiteltext"),
            `${scenario} / Manuscript`,
            pageErrors,
            minimumTarget,
          );
        });

        await test.step("Figures", async () => {
          await page.getByRole("button", { name: "Figuren", exact: true }).click();
          await expectWorkspaceContract(
            page,
            page.getByLabel("Figuren und Beziehungen"),
            `${scenario} / Figures`,
            pageErrors,
            minimumTarget,
          );
        });

        await test.step("Timeline", async () => {
          await page.getByRole("button", { name: "Timeline", exact: true }).click();
          await expectWorkspaceContract(
            page,
            page.getByRole("region", { name: "Timeline" }),
            `${scenario} / Timeline`,
            pageErrors,
            minimumTarget,
          );
        });

        await test.step("Places", async () => {
          await page.getByRole("button", { name: "Orte", exact: true }).click();
          await expectWorkspaceContract(
            page,
            page.locator(".places-workspace"),
            `${scenario} / Places`,
            pageErrors,
            minimumTarget,
          );
          // Up to 820px the cards carry no commands (PlaceNode.css).
          if (viewport.width > 820) {
            await expectZoomedOutPlaces(page, `${scenario} / Places zoomed out`);
          }
        });
      });
    }
  }
});

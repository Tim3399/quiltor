import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page } from "@playwright/test";
import { mockWorkshop } from "./support/application-api";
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

/** A world of one relationship, for the tests of the touch target check itself. */
const manuscript = {
  chapters: [
    {
      id: "audit-chapter",
      title: "Der Audit beginnt",
      body: "Mara betritt den Hafen und sucht das Gezeitenarchiv.",
      note: "Ein deterministisches Kapitel für den Produktvertrag.",
    },
  ],
  words: [],
  activeSymbols: ["„", "“", "…"],
};

const storyWorld = {
  nodes: [
    {
      id: "mara",
      x: 120,
      y: 120,
      type: "person" as const,
      name: "Mara Venn",
      label: "Kartographin",
      sub: "Liest lebende Karten.",
    },
    {
      id: "archiv",
      x: 480,
      y: 260,
      type: "ort" as const,
      name: "Gezeitenarchiv",
      label: "Ort",
      sub: "Ein gläserner Bau am Hafen.",
      mapX: 35,
      mapY: 45,
    },
  ],
  edges: [{ id: "audit-edge", from: "mara", to: "archiv", label: "sucht", directed: true }],
  timeline: [
    {
      id: "audit-moment",
      title: "Ankunft",
      date: "1847-09-03",
      note: "Mara erreicht den Hafen.",
    },
  ],
  presence: [],
};

async function mockSmallWorld(page: Page) {
  await mockWorkshop(page, {
    version: "design-product-matrix",
    world: {
      id: "design-product-matrix",
      title: "Design-Auditwelt",
      backupUrl: "",
      updated: "2026-08-26T10:00:00Z",
    },
    documents: { manuscript, storyWorld },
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

/**
 * What is wrong with the visible controls that take the pointer; one that takes none is no touch
 * target (support/hit-area.ts). `undersized`: a pointer hits less than `minimum` px one way.
 * `covered`: something else answers at its middle (T-229); such a control is listed there only.
 */
async function touchTargetFaults(page: Page, minimum: number) {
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
    .filter(({ cover }) => !cover)
    .filter(({ width, height }) => width + 0.5 < minimum || height + 0.5 < minimum)
    .map((size) => `${size.label} ${Math.round(size.width)}x${Math.round(size.height)}`);
  const covered = sizes
    .filter(({ cover }) => cover)
    .map((size) => `${size.label} under ${size.cover}`);
  return { undersized, covered };
}

/** 44px on the 390px touch viewport, 24px elsewhere (WCAG 2.2 AA 2.5.8). */
async function expectTouchTargets(page: Page, label: string, minimum: number) {
  const { undersized, covered } = await touchTargetFaults(page, minimum);
  expect(undersized, `${label} contains visible hit areas smaller than ${minimum}px`).toEqual([]);
  expect(covered, `${label} contains touch targets a finger does not reach`).toEqual([]);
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

test("the touch target check leaves out only what takes no pointer", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "The test sets the audit's touch viewport itself and only needs one run.",
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await mockSmallWorld(page);
  await page.goto("/?world=design-product-matrix");
  await page.getByRole("button", { name: "Figuren", exact: true }).click();
  const edgeLabel = page.locator(".graph-edge-label");

  // Zoomed out, a relationship label gives up its pointer target (D-742).
  await expect(edgeLabel).toHaveCSS("pointer-events", "none");
  expect((await touchTargetFaults(page, 44)).undersized).toEqual([]);
  await edgeLabel.evaluate((element) => element.style.setProperty("pointer-events", "auto"));
  expect((await touchTargetFaults(page, 44)).undersized).toEqual([
    expect.stringMatching(/^button\[sucht\] /),
  ]);
  await edgeLabel.evaluate((element) => element.style.removeProperty("pointer-events"));

  // Zoomed in, it takes the pointer and is measured like any control.
  const box = await edgeLabel.boundingBox();
  if (!box) throw new Error("the label has no box");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -600);
  await expect(edgeLabel).toHaveCSS("pointer-events", "auto");
  expect((await touchTargetFaults(page, 44)).undersized).toEqual([]);
  await edgeLabel.evaluate((element) => {
    element.style.minHeight = "0";
    element.style.height = "12px";
  });
  expect((await touchTargetFaults(page, 44)).undersized).toEqual([
    expect.stringMatching(/^button\[sucht\] /),
  ]);
});

test("the touch target check sees what lies on a target", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "The test sets the audit's touch viewport itself and only needs one run.",
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await mockSmallWorld(page);
  await page.goto("/?world=design-product-matrix");
  await expect(page.getByLabel("Kapiteltext")).toBeVisible();
  const target = page.getByRole("button", { name: "Figuren", exact: true });
  const covered = async () => (await touchTargetFaults(page, 44)).covered;
  expect(await covered()).toEqual([]);

  // One target, large enough and visible, with something small on its middle.
  const box = await target.boundingBox();
  if (!box) throw new Error("the target has no box");
  const cover = (style: string) =>
    page.evaluate((css) => {
      const sheet = document.createElement("div");
      sheet.className = "test-cover";
      sheet.style.cssText = `position: fixed; z-index: 2147483647; ${css}`;
      document.body.append(sheet);
    }, style);
  const uncover = () =>
    page.locator(".test-cover").evaluate((sheet) => sheet.parentElement?.removeChild(sheet));
  await cover(
    `left: ${box.x + box.width / 2 - 4}px; top: ${box.y + box.height / 2 - 4}px; width: 8px; height: 8px;`,
  );
  await expect(target).toBeVisible();
  expect(await covered()).toEqual(["button[Figuren] under div.test-cover"]);
  await uncover();

  // A sheet over the whole window, which the check once passed: every target is under it.
  await cover("inset: 0;");
  const faults = await touchTargetFaults(page, 44);
  expect(faults.undersized).toEqual([]);
  expect(faults.covered).toContain("button[Figuren] under div.test-cover");
  expect(faults.covered.every((fault) => fault.endsWith("under div.test-cover"))).toBe(true);
  await uncover();
  expect(await covered()).toEqual([]);

  // Large enough, but below the visible part of its box: a finger gets there only by scrolling.
  const boxed = (overflow: string) =>
    page.evaluate((value) => {
      const box = document.createElement("div");
      box.className = "test-cover";
      box.style.cssText = `position: fixed; z-index: 2147483647; left: 0; top: 0; width: 60px; height: 60px; background: white; overflow: ${value};`;
      const button = document.createElement("button");
      button.textContent = "Unten";
      button.style.cssText = "display: block; width: 48px; height: 48px; margin-top: 200px;";
      box.append(button);
      document.body.append(box);
    }, overflow);
  const below = async () =>
    (await covered()).filter((fault) => fault.startsWith("button[Unten]")).length;
  await boxed("auto");
  expect(await below(), "in a box that scrolls").toBe(0);
  await uncover();
  await boxed("hidden");
  expect(await below(), "in a box that only clips").toBe(1);
  await uncover();
});

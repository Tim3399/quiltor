import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./support/transient-network";
import { mockWorkshop } from "./support/application-api";

const auditViewports = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "laptop", width: 1024, height: 768 },
  { name: "narrow", width: 720, height: 800 },
  { name: "touch", width: 390, height: 844 },
] as const;

const auditThemes = ["light", "dark"] as const;
const axeTags = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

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

async function mockAuditWorld(page: Page) {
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

/** Every visible control under 44px that takes the pointer; one that takes none is no touch target. */
async function undersizedTouchTargets(page: Page) {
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
  return page.locator(selector).evaluateAll((controls) =>
    [...new Set(controls)].flatMap((control) => {
      if (
        control.closest('[aria-hidden="true"], [inert]') ||
        control.getAttribute("aria-disabled") === "true" ||
        (control instanceof HTMLButtonElement && control.disabled) ||
        (control instanceof HTMLInputElement && control.disabled) ||
        (control instanceof HTMLSelectElement && control.disabled) ||
        (control instanceof HTMLTextAreaElement && control.disabled)
      ) {
        return [];
      }
      const wrappingLabel =
        control instanceof HTMLInputElement && ["checkbox", "radio"].includes(control.type)
          ? control.closest("label")
          : null;
      const hitTarget = wrappingLabel ?? control;
      if (getComputedStyle(hitTarget).pointerEvents === "none") return [];
      const box = hitTarget.getBoundingClientRect();
      if (box.width + 0.5 >= 44 && box.height + 0.5 >= 44) return [];
      return [
        `${control.tagName.toLowerCase()}[${control.getAttribute("aria-label") ?? control.textContent?.trim() ?? ""}] ${Math.round(box.width)}x${Math.round(box.height)}`,
      ];
    }),
  );
}

async function expectTouchTargets(page: Page, label: string) {
  const undersized = await undersizedTouchTargets(page);
  expect(undersized, `${label} contains visible touch targets smaller than 44px`).toEqual([]);
}

async function expectWorkspaceContract(
  page: Page,
  marker: Locator,
  label: string,
  pageErrors: Error[],
  touch: boolean,
) {
  await expect(marker, `${label}: core content is not visible`).toBeVisible();
  await expect(
    page.locator("main.app-workspace"),
    `${label}: app main region is not visible`,
  ).toBeVisible();
  await expectNoDocumentOverflow(page, label);
  const results = await new AxeBuilder({ page }).withTags(axeTags).analyze();
  expect(results.violations, `${label}: Axe A/AA`).toEqual([]);
  if (touch) await expectTouchTargets(page, label);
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

        const touch = viewport.name === "touch";
        await test.step("Manuscript", async () => {
          await expectWorkspaceContract(
            page,
            page.getByLabel("Kapiteltext"),
            `${scenario} / Manuscript`,
            pageErrors,
            touch,
          );
        });

        await test.step("Figures", async () => {
          await page.getByRole("button", { name: "Figuren", exact: true }).click();
          await expectWorkspaceContract(
            page,
            page.getByLabel("Figuren und Beziehungen"),
            `${scenario} / Figures`,
            pageErrors,
            touch,
          );
        });

        await test.step("Timeline", async () => {
          await page.getByRole("button", { name: "Timeline", exact: true }).click();
          await expectWorkspaceContract(
            page,
            page.getByRole("region", { name: "Timeline" }),
            `${scenario} / Timeline`,
            pageErrors,
            touch,
          );
        });

        await test.step("Places", async () => {
          await page.getByRole("button", { name: "Orte", exact: true }).click();
          await expectWorkspaceContract(
            page,
            page.locator(".places-workspace"),
            `${scenario} / Places`,
            pageErrors,
            touch,
          );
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
  await mockAuditWorld(page);
  await page.goto("/?world=design-product-matrix");
  await page.getByRole("button", { name: "Figuren", exact: true }).click();
  const edgeLabel = page.locator(".graph-edge-label");

  // Zoomed out, a relationship label gives up its pointer target (D-742).
  await expect(edgeLabel).toHaveCSS("pointer-events", "none");
  expect(await undersizedTouchTargets(page)).toEqual([]);
  await edgeLabel.evaluate((element) => element.style.setProperty("pointer-events", "auto"));
  expect(await undersizedTouchTargets(page)).toEqual([expect.stringMatching(/^button\[sucht\] /)]);
  await edgeLabel.evaluate((element) => element.style.removeProperty("pointer-events"));

  // Zoomed in, it takes the pointer and is measured like any control.
  const box = await edgeLabel.boundingBox();
  if (!box) throw new Error("the label has no box");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -600);
  await expect(edgeLabel).toHaveCSS("pointer-events", "auto");
  expect(await undersizedTouchTargets(page)).toEqual([]);
  await edgeLabel.evaluate((element) => {
    element.style.minHeight = "0";
    element.style.height = "12px";
  });
  expect(await undersizedTouchTargets(page)).toEqual([expect.stringMatching(/^button\[sucht\] /)]);
});

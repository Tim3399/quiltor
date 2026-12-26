import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./support/transient-network";
import { mockExampleWorld } from "./support/example-world";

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

/** The size a finger or pointer can hit: the control's box joined with an absolutely positioned
 * `::after` laid over it (T-219 widens the place-card commands that way without moving the
 * layout). 44px on the 390px touch viewport, 24px elsewhere (WCAG 2.2 AA 2.5.8). */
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
  const undersized = await page.locator(selector).evaluateAll(
    (controls, minimum) =>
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
        const box = hitTarget.getBoundingClientRect();
        let { left, top, right, bottom } = box;
        const after = getComputedStyle(hitTarget, "::after");
        if (
          hitTarget instanceof HTMLElement &&
          after.content !== "none" &&
          after.pointerEvents !== "none" &&
          after.visibility === "visible" &&
          after.position === "absolute" &&
          getComputedStyle(hitTarget).position !== "static" &&
          hitTarget.offsetWidth > 0
        ) {
          // The pseudo-element's resolved values are in the control's own CSS px; a zoomed
          // canvas scales them on screen by the same factor as the control's box.
          const scale = box.width / hitTarget.offsetWidth;
          const matrix = new DOMMatrixReadOnly(after.transform === "none" ? "" : after.transform);
          const width = parseFloat(after.width);
          const height = parseFloat(after.height);
          const afterLeft =
            box.left + (hitTarget.clientLeft + parseFloat(after.left) + matrix.e) * scale;
          const afterTop =
            box.top + (hitTarget.clientTop + parseFloat(after.top) + matrix.f) * scale;
          if ([width, height, afterLeft, afterTop].every(Number.isFinite)) {
            left = Math.min(left, afterLeft);
            top = Math.min(top, afterTop);
            right = Math.max(right, afterLeft + width * scale);
            bottom = Math.max(bottom, afterTop + height * scale);
          }
        }
        const width = right - left;
        const height = bottom - top;
        if (width + 0.5 >= minimum && height + 0.5 >= minimum) return [];
        return [
          `${control.tagName.toLowerCase()}[${control.getAttribute("aria-label") ?? control.textContent?.trim() ?? ""}] ${Math.round(width)}x${Math.round(height)}`,
        ];
      }),
    minimum,
  );
  expect(undersized, `${label} contains visible hit areas smaller than ${minimum}px`).toEqual([]);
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
        });
      });
    }
  }
});

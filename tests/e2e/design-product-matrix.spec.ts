import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page } from "@playwright/test";
import { mockWorkshop } from "./support/application-api";
import { expect, test } from "./support/transient-network";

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

/**
 * What is wrong with the visible controls that take the pointer; one that takes none is no touch
 * target. `undersized`: under 44px. `covered`: something else answers at its middle, once it is
 * scrolled into view, so a finger does not reach it however large it is (T-229). Only boxes a
 * person can scroll bring it into view: a script also scrolls one that is `overflow: hidden`.
 */
async function touchTargetFaults(page: Page) {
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
  return page.locator(selector).evaluateAll((controls) => {
    const root = document.documentElement;
    /** Whether a finger scrolls the box in this direction. */
    const scrolls = (box: Element, axis: "overflowX" | "overflowY") => {
      if (box !== root) return ["auto", "scroll"].includes(getComputedStyle(box)[axis]);
      // The window takes its overflow from the page's root, or from the body where that says nothing.
      const own = getComputedStyle(root)[axis];
      const said = own === "visible" ? getComputedStyle(document.body)[axis] : own;
      return said !== "hidden" && said !== "clip";
    };
    /** Scrolls the middle of the target to the middle of the box, as far as the box goes. */
    const bringToMiddle = (box: Element, target: Element) => {
      const from = target.getBoundingClientRect();
      const to =
        box === root
          ? { left: 0, top: 0, width: innerWidth, height: innerHeight }
          : box.getBoundingClientRect();
      const left = from.left + from.width / 2 - to.left - to.width / 2;
      const top = from.top + from.height / 2 - to.top - to.height / 2;
      box.scrollBy({
        left: scrolls(box, "overflowX") ? left : 0,
        top: scrolls(box, "overflowY") ? top : 0,
        behavior: "instant",
      });
    };
    /** What answers at the middle of the target instead of it, or nothing. */
    const coverOf = (target: Element, control: Element) => {
      // The canvas is panned, not scrolled: a card may lie on another or outside the canvas.
      const canvas = target.closest(".react-flow__viewport") && target.closest(".react-flow");
      const scrolled: [Element, number, number][] = [];
      if (!canvas) {
        for (let above = target.parentElement; above; above = above.parentElement) {
          scrolled.push([above, above.scrollLeft, above.scrollTop]);
          bringToMiddle(above, target);
        }
      }
      const box = target.getBoundingClientRect();
      const [x, y] = [box.left + box.width / 2, box.top + box.height / 2];
      const hit = document.elementFromPoint(x, y);
      for (const [above, left, top] of scrolled) {
        above.scrollTo({ left, top, behavior: "instant" });
      }
      if (canvas) {
        const pane = canvas.getBoundingClientRect();
        const outside = x < pane.left || x > pane.right || y < pane.top || y > pane.bottom;
        if (outside || (hit && canvas.contains(hit))) return null;
      }
      if (!hit) return "nothing, it lies outside the window";
      if (target.contains(hit) || hit.closest("label")?.control === control) return null;
      return `${hit.tagName.toLowerCase()}.${hit.getAttribute("class") ?? ""}`;
    };
    const undersized: string[] = [];
    const covered: string[] = [];
    for (const control of new Set(controls)) {
      if (
        control.closest('[aria-hidden="true"], [inert]') ||
        control.getAttribute("aria-disabled") === "true" ||
        (control instanceof HTMLButtonElement && control.disabled) ||
        (control instanceof HTMLInputElement && control.disabled) ||
        (control instanceof HTMLSelectElement && control.disabled) ||
        (control instanceof HTMLTextAreaElement && control.disabled)
      ) {
        continue;
      }
      const wrappingLabel =
        control instanceof HTMLInputElement && ["checkbox", "radio"].includes(control.type)
          ? control.closest("label")
          : null;
      const hitTarget = wrappingLabel ?? control;
      if (getComputedStyle(hitTarget).pointerEvents === "none") continue;
      const name = `${control.tagName.toLowerCase()}[${control.getAttribute("aria-label") ?? control.textContent?.trim() ?? ""}]`;
      const box = hitTarget.getBoundingClientRect();
      if (box.width + 0.5 < 44 || box.height + 0.5 < 44) {
        undersized.push(`${name} ${Math.round(box.width)}x${Math.round(box.height)}`);
      }
      const cover = coverOf(hitTarget, control);
      if (cover) covered.push(`${name} under ${cover}`);
    }
    return { undersized, covered };
  });
}

async function expectTouchTargets(page: Page, label: string) {
  const { undersized, covered } = await touchTargetFaults(page);
  expect(undersized, `${label} contains visible touch targets smaller than 44px`).toEqual([]);
  expect(covered, `${label} contains touch targets a finger does not reach`).toEqual([]);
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
  expect((await touchTargetFaults(page)).undersized).toEqual([]);
  await edgeLabel.evaluate((element) => element.style.setProperty("pointer-events", "auto"));
  expect((await touchTargetFaults(page)).undersized).toEqual([
    expect.stringMatching(/^button\[sucht\] /),
  ]);
  await edgeLabel.evaluate((element) => element.style.removeProperty("pointer-events"));

  // Zoomed in, it takes the pointer and is measured like any control.
  const box = await edgeLabel.boundingBox();
  if (!box) throw new Error("the label has no box");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -600);
  await expect(edgeLabel).toHaveCSS("pointer-events", "auto");
  expect((await touchTargetFaults(page)).undersized).toEqual([]);
  await edgeLabel.evaluate((element) => {
    element.style.minHeight = "0";
    element.style.height = "12px";
  });
  expect((await touchTargetFaults(page)).undersized).toEqual([
    expect.stringMatching(/^button\[sucht\] /),
  ]);
});

test("the touch target check sees what lies on a target", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "The test sets the audit's touch viewport itself and only needs one run.",
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await mockAuditWorld(page);
  await page.goto("/?world=design-product-matrix");
  await expect(page.getByLabel("Kapiteltext")).toBeVisible();
  const target = page.getByRole("button", { name: "Figuren", exact: true });
  const covered = async () => (await touchTargetFaults(page)).covered;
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
  const faults = await touchTargetFaults(page);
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

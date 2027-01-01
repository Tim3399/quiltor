import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { mockExampleWorld, seedExampleWorld } from "./support/example-world";
import { labelFindings } from "./support/label-legibility";
import { waitForSettledLayout } from "./support/layout-settled";
import { expect, test } from "./support/world-fixture";

/*
 * T-373: every label of the example world can be read in full -- nothing truncated, cut off,
 * covered or lying on another. The example world is what a new author and the README see first.
 *
 * Geometry only, so one theme, one browser project (which goes through the sizes itself) and
 * Linux only: the findings depend on the system's fonts, and Linux is where CI measures.
 * `support/label-legibility.ts` says what counts; `label-legibility.spec.ts` shows it turn red.
 *
 * LABEL_INVENTORY=<dir> also writes a picture and the findings of every case into <dir>.
 */

type Workspace = "Text" | "Figuren" | "Timeline" | "Orte" | "Storyboard";
/** `fit` and `refit`: the dock's fit button pressed once and twice (T-373). */
type Zoom = "standard" | "min" | "max" | "fit" | "refit";
type Language = "de" | "en";

const SIZES = [
  { width: 320, height: 568 },
  { width: 390, height: 844 },
  { width: 844, height: 390 },
  { width: 768, height: 1024 },
  { width: 900, height: 660 },
  { width: 900, height: 760 },
  { width: 1440, height: 900 },
];
/** English is measured where the room is smallest and largest. */
const DESKTOP = { width: 1440, height: 900 };
const ENGLISH_SIZES = [SIZES[0], DESKTOP];
/** Below this width the canvas may offer no zoom control. */
const ZOOM_CONTROLS_FROM = 900;

const CANVASES: readonly Workspace[] = ["Figuren", "Orte", "Storyboard"];
const WORKSPACES: readonly Workspace[] = ["Text", "Figuren", "Timeline", "Orte", "Storyboard"];

/** What each interface calls the views. */
const NAMES = {
  de: { status: "Arbeitsstand", more: "Weitere Aktionen" },
  en: { status: "Working state", more: "More actions" },
} as const;
const ENGLISH_VIEW: Record<Workspace, string> = {
  Text: "Manuscript",
  Figuren: "Characters",
  Timeline: "Timeline",
  Orte: "Places",
  Storyboard: "Storyboard",
};

/** What a view has to show before it counts: an app bar alone has labels too. */
const CONTENT: Record<Workspace, string> = {
  Text: ".cm-content",
  Figuren: ".react-flow__node",
  Timeline: ".timeline-workspace h1",
  Orte: ".react-flow__node",
  Storyboard: ".storyboard-flow .react-flow__node",
};

test.skip(process.platform !== "linux", "The findings depend on fonts; Linux is the measure.");

async function openWorld(page: Page, language: Language) {
  await page.addInitScript((chosen) => {
    localStorage.setItem("quiltor-theme", "light");
    localStorage.setItem("quiltor-interface-language", chosen);
  }, language);
  await mockExampleWorld(page, { lang: language });
  await page.goto("/?world=example-world");
  // The first load of a busy CI machine takes longer than an assertion waits by itself.
  await expect(page.getByRole("contentinfo", { name: NAMES[language].status })).toBeVisible({
    timeout: 20_000,
  });
}

/**
 * Steps the canvas to its smallest or largest zoom, until the control says it can go no
 * further. False when this width offers no usable zoom control.
 */
async function zoomTo(page: Page, zoom: Zoom): Promise<boolean> {
  if (zoom === "standard") return true;
  if (zoom === "fit" || zoom === "refit") {
    const fit = page.locator(".react-flow__controls-fitview").first();
    for (let press = 0; press < (zoom === "fit" ? 1 : 2); press += 1) {
      await fit.click();
      await waitForSettledLayout(page);
    }
    return true;
  }
  const control = page
    .locator(zoom === "min" ? ".react-flow__controls-zoomout" : ".react-flow__controls-zoomin")
    .first();
  if (!(await control.isVisible())) return false;
  for (let step = 0; step < 40; step += 1) {
    if (await control.isDisabled()) break;
    const clicked = await control
      .click({ timeout: 3_000 })
      .then(() => true)
      .catch(() => false);
    if (!clicked) return false;
  }
  return true;
}

/** A fitted view of the places names at least half of them on the canvas (D-869). */
async function expectPlacesNamed(page: Page, id: string) {
  const { all, named } = await page.evaluate(() => {
    const canvas = document.querySelector(".places-flow-area .react-flow")?.getBoundingClientRect();
    const nodes = [...document.querySelectorAll<HTMLElement>(".react-flow__node-place")];
    const readable = nodes.filter((node) => {
      const box = node.getBoundingClientRect();
      // A marker of the overview tier shows one letter; a name has more.
      return (
        canvas &&
        node.innerText.trim().length >= 4 &&
        box.left >= canvas.left - 1 &&
        box.right <= canvas.right + 1 &&
        box.top >= canvas.top - 1 &&
        box.bottom <= canvas.bottom + 1
      );
    });
    return { all: nodes.length, named: readable.length };
  });
  expect.soft(named * 2, `${id}: ${named} of ${all} places named`).toBeGreaterThanOrEqual(all);
}

async function check(page: Page, id: string, zoom: Zoom = "standard") {
  await waitForSettledLayout(page);
  const found = await labelFindings(page, {
    panelsCover: zoom === "standard" || zoom === "fit" || zoom === "refit",
    cardsPile: zoom === "min",
  });
  const target = process.env.LABEL_INVENTORY;
  if (target) {
    mkdirSync(target, { recursive: true });
    const file = id.replaceAll(" ", "_");
    await page.screenshot({ path: join(target, `${file}.png`) });
    writeFileSync(join(target, `${file}.json`), JSON.stringify(found, null, 2));
  }
  expect.soft(found, id).toEqual([]);
}

const VIEWS: { workspace: Workspace; menu?: boolean }[] = [
  ...WORKSPACES.map((workspace) => ({ workspace })),
  { workspace: "Text", menu: true },
];

for (const { workspace, menu } of VIEWS) {
  const view = `${workspace}${menu ? " menu" : ""}`;
  test(`${view}: every label can be read in full at every size`, async ({ page }) => {
    test.setTimeout(360_000);
    for (const language of ["de", "en"] as const) {
      for (const size of language === "de" ? SIZES : ENGLISH_SIZES) {
        const zooms: readonly Zoom[] =
          // Zoomed out and in where the room is smallest and largest.
          language === "de" &&
          CANVASES.includes(workspace) &&
          (size === SIZES[1] || size === DESKTOP)
            ? ["standard", "min", "max"]
            : ["standard"];
        const presses: readonly Zoom[] =
          language === "de" && workspace === "Orte" && (size === SIZES[0] || size === SIZES[1])
            ? ["fit", "refit"]
            : [];
        for (const zoom of [...zooms, ...presses]) {
          const id = `${view} ${size.width}x${size.height} ${language} ${zoom}`;
          await page.setViewportSize(size);
          await openWorld(page, language);
          if (workspace !== "Text") {
            const button = language === "de" ? workspace : ENGLISH_VIEW[workspace];
            await page.getByRole("button", { name: button, exact: true }).click();
          }
          await expect(page.locator(CONTENT[workspace]).first()).toBeVisible();
          await waitForSettledLayout(page);
          if (!(await zoomTo(page, zoom))) {
            expect.soft(size.width, `${id}: no zoom control`).toBeLessThan(ZOOM_CONTROLS_FROM);
            continue;
          }
          if (menu) {
            await page.getByRole("button", { name: NAMES[language].more }).click();
            await expect(page.getByRole("menu")).toBeVisible();
          }
          await check(page, id, zoom);
          // On a phone lying down the minimap's strip leaves a low canvas, and the places are
          // markers there, as they were before (T-373).
          const low = size.height < 500;
          if (workspace === "Orte" && !low && zoom !== "min" && zoom !== "max") {
            await expectPlacesNamed(page, id);
          }
        }
      }
    }
  });
}

// On a phone the toolbar's select may end in an ellipsis (D-854): its list names all in full.
for (const [workspace, select] of [
  ["Timeline", ".timeline-time-system-select"],
  ["Storyboard", ".storyboard-board-select"],
] as const) {
  test(`${workspace}: the list of a shortened select names it in full`, async ({ page }) => {
    await page.setViewportSize(SIZES[0]);
    await openWorld(page, "de");
    await page.getByRole("button", { name: workspace, exact: true }).click();
    const label = page.locator(`${select} .ui-select-option__label`);
    const chosen = await label.getAttribute("title");
    expect(chosen).toBeTruthy();
    await expect(label).toHaveText(chosen ?? "");
    await page.locator(select).click();
    await expect(page.getByRole("option", { name: chosen ?? "", exact: true })).toBeVisible();
    await check(page, `${workspace} select open`);
  });
}

/**
 * The dialogs the example world opens: export, versions and backups, import, the assistant. They
 * run against a seeded world, since export and versions ask the server.
 */
const DIALOGS: { name: string; open: (page: Page) => Promise<void> }[] = [
  {
    name: "Export",
    open: async (page) => {
      await page.getByRole("button", { name: "Weitere Aktionen" }).click();
      await page.getByRole("menuitem", { name: "DOCX fürs Lektorat", exact: true }).click();
      await expect(page.getByRole("dialog", { name: "DOCX-Inhalt prüfen" })).toBeVisible();
    },
  },
  {
    name: "Versionen",
    open: async (page) => {
      await page.getByRole("button", { name: "Mehr", exact: true }).click();
      await page.getByRole("menuitem", { name: "Versionen & Sicherungen", exact: true }).click();
      await expect(page.getByRole("dialog", { name: "Versionen & Sicherungen" })).toBeVisible();
    },
  },
  {
    name: "Import",
    open: async (page) => {
      await page.goto("/");
      await page.getByRole("button", { name: "Importieren", exact: true }).click();
      await page.getByRole("button", { name: "Manuskript", exact: true }).click();
      await expect(page.getByRole("dialog", { name: "Manuskript importieren" })).toBeVisible();
    },
  },
  {
    name: "Assistent",
    open: async (page) => {
      await page
        .getByRole("button", { name: /Assistent/ })
        .first()
        .click();
      // A sheet on a phone, a drawer beside the work on a wider window.
      await expect(
        page
          .getByRole("dialog", { name: "Lokaler Assistent" })
          .or(page.getByRole("complementary", { name: "Lokaler Assistent" })),
      ).toBeVisible();
    },
  },
];

test("Dialogs: every label can be read in full", async ({ page }) => {
  test.setTimeout(180_000);
  await page.addInitScript(() => {
    localStorage.setItem("quiltor-theme", "light");
    localStorage.setItem("quiltor-interface-language", "de");
  });
  const world = await seedExampleWorld(page, { open: false });
  for (const size of [SIZES[1], DESKTOP]) {
    await page.setViewportSize(size);
    for (const dialog of DIALOGS) {
      await page.goto(`/?world=${world.id}`);
      await expect(page.getByRole("contentinfo", { name: "Arbeitsstand" })).toBeVisible();
      await dialog.open(page);
      await check(page, `Dialog ${dialog.name} ${size.width}x${size.height}`);
      await page.keyboard.press("Escape");
    }
  }
});

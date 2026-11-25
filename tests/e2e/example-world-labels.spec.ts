import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { mockExampleWorld, seedExampleWorld } from "./support/example-world";
import { labelFindings } from "./support/label-legibility";
import { waitForSettledLayout } from "./support/layout-settled";
import { expect, test } from "./support/world-fixture";

/*
 * T-373: every label of the example world can be read in full -- nothing truncated, nothing
 * cut off by its container, no label lying under another. The example world is what a new
 * author and the README see first.
 *
 * Each case is one view of the base world at one zoom in one theme, in every project
 * viewport. The cases the inventory (quiltor-kb dev/D-T-373-1.md) found broken are marked
 * `test.fail` with their finding id, so they stay visible and the fix part (T-373 part 2)
 * turns them on by deleting the entry.
 *
 * LABEL_INVENTORY=<dir> also writes a picture and the findings of every case into <dir>.
 */

type Workspace = "Text" | "Figuren" | "Timeline" | "Orte" | "Storyboard";
type Zoom = "standard" | "min" | "max";
type Theme = "light" | "dark";

const CANVASES: readonly Workspace[] = ["Figuren", "Orte", "Storyboard"];
const WORKSPACES: readonly Workspace[] = ["Text", "Figuren", "Timeline", "Orte", "Storyboard"];

/**
 * A rule added for the run, for the mutation that proves the check can turn red: a card
 * narrower than its name must be found.
 */
const SHRINK = "";

/** Known findings: `<project> <case>` -> finding ids in the inventory (dev/D-T-373-1.md). */
const KNOWN: Record<string, string> = {
  "wide Storyboard max dark": "F-373-5",
  "wide Storyboard max light": "F-373-5",
  "wide Storyboard min dark": "F-373-5",
  "wide Storyboard min light": "F-373-5",
  "wide Storyboard standard dark": "F-373-5",
  "wide Storyboard standard light": "F-373-5",
  "wide Timeline standard dark": "F-373-6",
  "wide Timeline standard light": "F-373-6",
  "regular Figuren max dark": "F-373-10",
  "regular Figuren max light": "F-373-10",
  "regular Figuren standard dark": "F-373-7, F-373-8",
  "regular Figuren standard light": "F-373-7, F-373-8",
  "regular Storyboard max dark": "F-373-5, F-373-9",
  "regular Storyboard max light": "F-373-5, F-373-9",
  "regular Storyboard min dark": "F-373-5",
  "regular Storyboard min light": "F-373-5",
  "regular Storyboard standard dark": "F-373-5",
  "regular Storyboard standard light": "F-373-5",
  "regular Timeline standard dark": "F-373-6",
  "regular Timeline standard light": "F-373-6",
  "compact Orte standard dark": "F-373-7",
  "compact Orte standard light": "F-373-7",
};

async function openWorld(page: Page, theme: Theme) {
  await page.addInitScript((chosen) => {
    localStorage.setItem("quiltor-theme", chosen);
    localStorage.setItem("quiltor-interface-language", "de");
  }, theme);
  await mockExampleWorld(page);
  await page.goto("/?world=example-world");
  await expect(page.getByRole("contentinfo", { name: "Arbeitsstand" })).toBeVisible();
  if (SHRINK) await page.addStyleTag({ content: SHRINK });
}

/**
 * Steps the canvas to its smallest or largest zoom, until the control says it can go no
 * further. False when this width offers no usable zoom control (F-373-11).
 */
async function zoomTo(page: Page, zoom: Zoom): Promise<boolean> {
  if (zoom === "standard") return true;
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

// One test per view and project, its variants checked one after another: a test per variant
// would be 72 in every project and push the product suite past its CI slots.
const VIEWS: { workspace: Workspace; menu?: boolean }[] = [
  ...WORKSPACES.map((workspace) => ({ workspace })),
  { workspace: "Text", menu: true },
];

for (const { workspace, menu } of VIEWS) {
  const view = `${workspace}${menu ? " menu" : ""}`;
  test(`${view}: every label can be read in full at every zoom, in both themes`, async ({
    browser,
  }, testInfo) => {
    test.setTimeout(180_000);
    const zooms: readonly Zoom[] = CANVASES.includes(workspace)
      ? ["standard", "min", "max"]
      : ["standard"];
    for (const theme of ["light", "dark"] as const) {
      for (const zoom of zooms) {
        const id = `${view} ${zoom} ${theme}`;
        const context = await browser.newContext(testInfo.project.use);
        const page = await context.newPage();
        try {
          await openWorld(page, theme);
          if (workspace !== "Text") {
            await page.getByRole("button", { name: workspace, exact: true }).click();
          }
          await waitForSettledLayout(page);
          if (!(await zoomTo(page, zoom))) {
            testInfo.annotations.push({ type: "skipped variant", description: `${id}: F-373-11` });
            continue;
          }
          if (menu) {
            await page.getByRole("button", { name: "Weitere Aktionen" }).click();
            await expect(page.getByRole("menu")).toBeVisible();
          }
          await waitForSettledLayout(page);

          const found = await labelFindings(page);
          const target = process.env.LABEL_INVENTORY;
          if (target) {
            const dir = join(target, testInfo.project.name);
            mkdirSync(dir, { recursive: true });
            const file = id.replaceAll(" ", "_");
            await page.screenshot({ path: join(dir, `${file}.png`) });
            writeFileSync(join(dir, `${file}.json`), JSON.stringify(found, null, 2));
          }
          const known = KNOWN[`${testInfo.project.name} ${id}`];
          if (known) {
            // Still broken, as the inventory says. Once fixed, this turns red: delete the entry.
            expect
              .soft(found, `${id}: known ${known} fixed? delete its KNOWN entry`)
              .not.toEqual([]);
          } else {
            expect.soft(found, id).toEqual([]);
          }
        } finally {
          await context.close();
        }
      }
    }
  });
}

/**
 * The dialogs the example world opens (T-373 part 2): export, versions and backups, import,
 * the assistant. They run against a seeded world, since export and versions ask the server.
 * Quiltor has no settings dialog of its own.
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

test("Dialogs: every label can be read in full, in both themes", async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  await page.addInitScript(() => localStorage.setItem("quiltor-interface-language", "de"));
  const world = await seedExampleWorld(page, { open: false });
  for (const theme of ["light", "dark"] as const) {
    for (const dialog of DIALOGS) {
      const id = `Dialog ${dialog.name} standard ${theme}`;
      await page.goto(`/?world=${world.id}`);
      await page.evaluate((chosen) => localStorage.setItem("quiltor-theme", chosen), theme);
      await page.reload();
      await expect(page.getByRole("contentinfo", { name: "Arbeitsstand" })).toBeVisible();
      await dialog.open(page);
      if (SHRINK) await page.addStyleTag({ content: SHRINK });
      await waitForSettledLayout(page);
      const found = await labelFindings(page);
      const target = process.env.LABEL_INVENTORY;
      if (target) {
        const dir = join(target, testInfo.project.name);
        mkdirSync(dir, { recursive: true });
        const file = id.replaceAll(" ", "_");
        await page.screenshot({ path: join(dir, `${file}.png`) });
        writeFileSync(join(dir, `${file}.json`), JSON.stringify(found, null, 2));
      }
      const known = KNOWN[`${testInfo.project.name} ${id}`];
      if (known) {
        expect.soft(found, `${id}: known ${known} fixed? delete its KNOWN entry`).not.toEqual([]);
      } else {
        expect.soft(found, id).toEqual([]);
      }
      await page.keyboard.press("Escape");
    }
  }
});

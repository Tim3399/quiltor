import type { Page } from "@playwright/test";
import type { Manuscript } from "../../packages/client/src/modules/manuscript";
import { seedManuscriptWorld } from "./support/seed";
import { expect, test } from "./support/world-fixture";

// The later half of the chapters sits in a folder, so both indents are measured.
function book(chapters: number): Manuscript {
  const firstNested = Math.ceil(chapters / 2);
  return {
    chapters: Array.from({ length: chapters }, (_, index) => ({
      id: `c${index + 1}`,
      title: `Das Wrack in der Bucht ${index + 1}`,
      body: "Nebel über dem Hafen.",
      note: "",
    })),
    structure: {
      folders: [{ id: "part", title: "Teil eins" }],
      items: [
        ...Array.from({ length: chapters }, (_, index) => ({
          id: `i${index + 1}`,
          kind: "chapter" as const,
          chapterId: `c${index + 1}`,
          position: index < firstNested ? index : index - firstNested,
          ...(index < firstNested ? {} : { parentFolderId: "part" }),
        })),
        { id: "part-item", kind: "folder" as const, folderId: "part", position: firstNested },
      ],
    },
  };
}

async function openList(page: Page) {
  if (!(await page.locator(".binder-tree").isVisible())) {
    await page
      .getByRole("toolbar", { name: "Manuskript" })
      .getByRole("button", { name: "Kapitel", exact: true })
      .click();
  }
  await expect(page.locator(".binder-tree")).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => true));
}

/** The number's ink against the title, per row: a Range measures the text, not its box. */
function measureRows(page: Page) {
  return page.locator(".binder-chapter-row").evaluateAll((rows) =>
    rows.map((row) => {
      const number = row.querySelector(".chapter-number")!;
      const name = row.querySelector(".chapter-name")!.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(number);
      const ink = range.getBoundingClientRect();
      return {
        number: number.textContent ?? "",
        depth: row.getAttribute("data-binder-depth"),
        clearance: name.left - ink.right,
        inside: ink.left - row.getBoundingClientRect().left,
        column: number.getBoundingClientRect().width,
        titleLeft: name.left,
        titleWidth: name.width,
      };
    }),
  );
}

const fonts = [
  { label: "the manuscript type", css: "" },
  {
    label: "a wider type",
    css: ".chapter-number { font-family: Verdana, 'DejaVu Sans', sans-serif !important }",
  },
  {
    label: "large type",
    css: ".chapter-number, .chapter-name { font-size: 22px !important }",
  },
];

for (const count of [41, 100]) {
  test(`The Roman numerals of ${count} chapters never reach the titles`, async ({ page }) => {
    await seedManuscriptWorld(page, `Kapitelliste ${count}`, book(count));
    await openList(page);
    for (const { label, css } of fonts) {
      const style = css ? await page.addStyleTag({ content: css }) : null;
      const rows = await measureRows(page);
      expect(rows).toHaveLength(count);
      for (const row of rows) {
        const where = `${row.number} in ${label}`;
        expect(row.clearance, where).toBeGreaterThan(0);
        expect(row.inside, where).toBeGreaterThanOrEqual(0);
        expect(row.titleWidth, where).toBeGreaterThan(40);
      }
      // Titles of one level share an edge.
      for (const depth of ["0", "1"]) {
        const edges = rows.filter((row) => row.depth === depth).map((row) => row.titleLeft);
        expect(Math.max(...edges) - Math.min(...edges), label).toBeLessThan(1);
      }
      await style?.evaluate((element) => (element as Element).remove());
    }
  });
}

test("The numeral column stays narrow in a short book", async ({ page }) => {
  await seedManuscriptWorld(page, "Kapitelliste 3", book(3));
  await openList(page);
  for (const row of await measureRows(page)) expect(row.column).toBeLessThanOrEqual(25);
});

test("Typing replaces the placeholder name of a new folder", async ({ page }) => {
  await seedManuscriptWorld(page, "Neuer Ordner", book(3));
  await openList(page);
  await page.getByRole("button", { name: "Ordner hinzufügen" }).click();
  const name = page.getByRole("textbox", { name: "Ordnername" });
  await expect(name).toBeFocused();
  await page.keyboard.type("Teil zwei");
  await expect(name).toHaveValue("Teil zwei");
});

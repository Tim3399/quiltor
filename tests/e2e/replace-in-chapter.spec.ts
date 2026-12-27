import type { Page } from "@playwright/test";
import type { Manuscript } from "../../packages/client/src/modules/manuscript";
import { seedManuscriptWorld } from "./support/seed";
import { openToolbarOverflow } from "./support/toolbar-overflow";
import { expect, test } from "./support/world-fixture";

// T-204: search and replace in the open chapter, by keyboard, and what the server keeps of it.

const BODY = "Herr Kern ging. Herr Lau und  Herr Tor kamen.";
const BOOK: Manuscript = {
  chapters: [
    {
      id: "c1",
      title: "Die Ankunft",
      body: BODY,
      note: "",
      marks: [{ kind: "bold", from: 16, to: 24 }],
    },
    { id: "c2", title: "Der Hafen", body: "Herr Kern wartet.", note: "" },
  ],
};

const bar = (page: Page) => page.getByRole("search", { name: "Suchen und ersetzen" });
const text = (page: Page) => page.getByLabel("Kapiteltext");
const searchField = (page: Page) => bar(page).getByRole("textbox", { name: "Suchen", exact: true });
const replaceField = (page: Page) => bar(page).getByRole("textbox", { name: "Ersetzen durch" });
const saved = async (page: Page, world: string) => {
  const answer = await page.request.get(`/api/manuscript?world=${world}`);
  return (await answer.json()).payload.chapters[0];
};

/** The key of this platform: the page reads it from the navigator, as the shortcut does. */
async function pressReplace(page: Page) {
  const apple = await page.evaluate(() => /Mac/i.test(navigator.platform));
  await page.keyboard.press(apple ? "Meta+Shift+h" : "Control+h");
}

test("Search and replace by keyboard alone, and the server takes the result", async ({ page }) => {
  const world = await seedManuscriptWorld(page, "Ersetzen", BOOK);
  await text(page).click();
  // The search goes on from the caret: from the start of the chapter.
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ArrowLeft");
  await pressReplace(page);
  await expect(searchField(page)).toBeFocused();
  await expect(searchField(page)).toHaveValue("");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.keyboard.type("Herr ");
  await page.keyboard.press("Tab");
  await expect(replaceField(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(text(page)).toHaveText("Kern ging. Herr Lau und  Herr Tor kamen.");
  await expect(replaceField(page)).toBeFocused();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(text(page)).toHaveText(BODY);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(text(page)).toHaveText("Kern ging. Herr Lau und  Herr Tor kamen.");

  await bar(page).getByRole("button", { name: "Alle im Kapitel ersetzen (2)" }).press("Enter");
  await expect(text(page)).toHaveText("Kern ging. Lau und  Tor kamen.");
  await searchField(page).fill("  ");
  await replaceField(page).fill(" ");
  await bar(page).getByRole("button", { name: "Alle im Kapitel ersetzen (1)" }).press("Enter");
  const result = "Kern ging. Lau und Tor kamen.";
  await expect(text(page)).toHaveText(result);
  await expect
    .poll(() => saved(page, world.id))
    .toMatchObject({ body: result, marks: [{ kind: "bold", from: 11, to: 14 }] });

  await searchField(page).press("Escape");
  await expect(bar(page)).toHaveCount(0);
  await expect(text(page)).toBeFocused();
});

test("The bar opens with the selected word, from the menu and from another view", async ({
  page,
}) => {
  await seedManuscriptWorld(page, "Ersetzen", BOOK);
  await text(page)
    .getByText("Kern")
    .first()
    .dblclick({ position: { x: 4, y: 8 } });
  const word = await page.evaluate(() => getSelection()?.toString().trim());
  await openToolbarOverflow(page, "Manuskript");
  await page.getByRole("menuitem", { name: /Suchen und ersetzen/ }).click();
  await expect(searchField(page)).toBeFocused();
  await expect(searchField(page)).toHaveValue(word ?? "");
  await bar(page).getByRole("button", { name: "Textsuche schließen" }).click();

  await page.getByRole("button", { name: "Figuren", exact: true }).click();
  await expect(text(page)).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByLabel("Suchbegriff").fill("ersetzen");
  await page.getByRole("option", { name: /Suchen und ersetzen/ }).click();
  await expect(searchField(page)).toBeFocused();

  // Shown again later, the manuscript opens no bar by itself.
  await bar(page).getByRole("button", { name: "Textsuche schließen" }).click();
  await page.getByRole("button", { name: "Figuren", exact: true }).click();
  await expect(text(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Text", exact: true }).click();
  await expect(text(page)).toBeVisible();
  await expect(bar(page)).toHaveCount(0);
});

for (const [language, label] of [
  ["de", "Suchen und ersetzen"],
  ["en", "Search and replace"],
] as const)
  test(`The bar fits into 320 px and leaves room for the text, ${language}`, async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "wide", "The spec sets the width of the window itself.");
    await page.addInitScript(
      (locale) => localStorage.setItem("quiltor-interface-language", locale),
      language,
    );
    await page.setViewportSize({ width: 320, height: 640 });
    const world = await seedManuscriptWorld(page, "Ersetzen", BOOK, { open: false });
    await page.goto(`/?world=${world.id}`);
    await page.getByLabel(language === "de" ? "Kapiteltext" : "Chapter text").click();
    await pressReplace(page);
    const search = page.getByRole("search", { name: label });
    await search.getByRole("textbox").first().fill("Herr ");
    const box = await search.boundingBox();
    expect(box?.height).toBeLessThan(400);
    const cut = await search.evaluate((element) =>
      [...element.querySelectorAll<HTMLElement>("*")]
        .filter((part) => {
          const { left, right, width } = part.getBoundingClientRect();
          return width > 1 && (left < 0 || right > window.innerWidth);
        })
        .map((part) => part.className),
    );
    expect(cut).toEqual([]);
    await testInfo.attach(`replace-${language}`, {
      body: await page.screenshot(),
      contentType: "image/png",
    });
  });

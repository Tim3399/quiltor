import type { Locator, Page } from "@playwright/test";
import type { Manuscript } from "../../packages/client/src/modules/manuscript";
import { seedManuscriptWorld } from "./support/seed";
import { openToolbarOverflow } from "./support/toolbar-overflow";
import { expect, test } from "./support/world-fixture";

// T-204: the word goals of a chapter and of the book, from every place they are opened from.

const BOOK: Manuscript = {
  chapters: [
    { id: "c1", title: "Die Ankunft", body: "Der Morgen lag still über dem Hafen.", note: "" },
    { id: "c2", title: "Beiseite", body: "Drei Wörter mehr.", note: "", inBook: false },
  ],
};

const goals = (page: Page) => page.getByRole("dialog", { name: "Schreibziele", exact: true });
const bookGoal = (page: Page) => goals(page).getByLabel("Wortziel des Buches");
const chapterGoal = (page: Page) => page.getByLabel("Wortziel des Kapitels");

async function closeInto(page: Page, trigger: Locator) {
  await page.keyboard.press("Escape");
  await expect(goals(page)).toHaveCount(0);
  await expect(trigger).toBeFocused();
}

async function openDetails(page: Page) {
  if (!(await chapterGoal(page).isVisible()))
    await page
      .getByRole("toolbar", { name: "Manuskript" })
      .getByRole("button", { name: "Details", exact: true })
      .click();
  await expect(chapterGoal(page)).toBeVisible();
}

/** What a reload reads: the manuscript as the server has it. */
async function stored(page: Page, world: string) {
  const answer = await page.request.get(`/api/manuscript?world=${world}`);
  const { payload } = await answer.json();
  return { book: payload.writingGoal, chapter: payload.chapters[0].wordTarget };
}

test("Both goals survive a reload, when they are set and when they are taken away", async ({
  page,
}) => {
  const world = await seedManuscriptWorld(page, "Schreibziele", BOOK);
  const words = page.locator(".status-bar").getByText(/Wörter/);
  await expect(words).toHaveText("7 Wörter gesamt");

  const trigger = await openToolbarOverflow(page, "Manuskript", "Schreibziele");
  await bookGoal(page).fill("5");
  const bar = goals(page).getByRole("progressbar");
  await expect(bar).toHaveAttribute("aria-valuetext", "7 von 5 Wörtern (140 %)");
  await closeInto(page, trigger);
  await expect(words).toHaveText("7 von 5 Wörtern");
  await openDetails(page);
  await chapterGoal(page).fill("2000");
  await expect
    .poll(() => stored(page, world.id))
    .toEqual({
      book: { wordTarget: 5 },
      chapter: 2000,
    });

  await page.reload();
  await expect(words).toHaveText("7 von 5 Wörtern");
  await openDetails(page);
  await expect(chapterGoal(page)).toHaveValue("2000");
  await chapterGoal(page).fill("");
  const button = page.getByRole("button", { name: "Schreibziele für das Buch" });
  await button.click();
  await expect(bookGoal(page)).toHaveValue("5");
  await bookGoal(page).fill("");
  await closeInto(page, button);
  await expect.poll(() => stored(page, world.id)).toEqual({ book: undefined, chapter: undefined });

  await page.reload();
  await expect(words).toHaveText("7 Wörter gesamt");
  await openDetails(page);
  await expect(chapterGoal(page)).toHaveValue("");
});

test("The palette opens the goals and gives the focus back to the text", async ({ page }) => {
  await seedManuscriptWorld(page, "Schreibziele", BOOK);
  const text = page.getByLabel("Kapiteltext");
  await text.click();
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByLabel("Suchbegriff").fill("Schreibziele");
  await page.getByRole("option", { name: /Schreibziele/ }).click();
  await expect(bookGoal(page)).toBeVisible();
  await closeInto(page, text);
});

for (const [language, title, label] of [
  ["de", "Schreibziele", "Wortziel des Buches"],
  ["en", "Writing goals", "Word goal of the book"],
] as const)
  for (const theme of ["light", "dark"] as const)
    test(`Nothing of the dialog is cut off at 320 px, ${language}, ${theme}`, async ({
      page,
    }, testInfo) => {
      test.skip(testInfo.project.name !== "wide", "The spec sets the width of the window itself.");
      await page.addInitScript(
        ([locale, scheme]) => {
          localStorage.setItem("quiltor-interface-language", locale);
          localStorage.setItem("quiltor-theme", scheme);
        },
        [language, theme],
      );
      await seedManuscriptWorld(
        page,
        "Schreibziele",
        {
          ...BOOK,
          writingGoal: { wordTarget: 10_000_000, dailyWords: 100_000, dueDate: "2020-01-01" },
        },
        { open: false },
      ).then((world) => page.goto(`/?world=${world.id}`));
      await page.getByLabel(language === "de" ? "Kapiteltext" : "Chapter text").click();
      await page.setViewportSize({ width: 320, height: 640 });
      await page.keyboard.press("ControlOrMeta+k");
      await page.getByRole("combobox").fill(title);
      await page.getByRole("option", { name: title }).click();
      const dialog = page.getByRole("dialog", { name: title, exact: true });
      // An error is the longest text the field shows.
      await dialog.getByLabel(label).fill("10000001");
      await expect(dialog.getByLabel(label)).toHaveAttribute("aria-invalid", "true");
      const cut = await dialog.evaluate((element) =>
        [element, ...element.querySelectorAll<HTMLElement>("*")]
          .filter((part) => {
            const box = part.getBoundingClientRect();
            return box.width > 1 && (box.left < 0 || box.right > window.innerWidth);
          })
          .map((part) => part.className),
      );
      expect(cut).toEqual([]);
      expect(await dialog.evaluate((part) => part.scrollWidth - part.clientWidth)).toBe(0);
      await testInfo.attach(`goals-${language}-${theme}`, {
        body: await page.screenshot(),
        contentType: "image/png",
      });
    });

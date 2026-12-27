import type { Page } from "@playwright/test";
import type { Manuscript } from "../../packages/client/src/modules/manuscript";
import { buildExampleWorld } from "../world/index.mjs";
import { seedManuscriptWorld } from "./support/seed";
import { openToolbarOverflow } from "./support/toolbar-overflow";
import { expect, test } from "./support/world-fixture";

// T-489: the writing garden in the application.

const BOOK: Manuscript = {
  chapters: [{ id: "c1", title: "Die Ankunft", body: "Der Morgen lag still.", note: "" }],
};
/** Noon of a day in the time zone of the page. */
const setDay = (page: Page, day: number) => page.clock.setFixedTime(new Date(2026, 2, day, 12));
const grown = (...days: number[]): Manuscript => ({
  ...BOOK,
  writingDays: Object.fromEntries(
    days.map((day) => [`2026-03-${String(day).padStart(2, "0")}`, 120]),
  ),
});
const text = (page: Page) => page.getByLabel("Kapiteltext");
const small = (page: Page) => page.getByRole("button", { name: /^Schreibgarten: / });
const large = (page: Page) => page.getByRole("dialog", { name: "Schreibgarten", exact: true });

/** The list of chapters, which holds the small garden; on a phone it is a sheet. */
async function openChapters(page: Page) {
  const list = page
    .getByRole("toolbar", { name: "Manuskript" })
    .getByRole("button", { name: "Kapitel", exact: true });
  await list.waitFor();
  if ((await list.getAttribute("aria-expanded")) !== "true") await list.click();
}

async function writeAtTheEnd(page: Page, words: string) {
  await text(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.insertText(words);
}

test("The first day over the minimum lets the garden appear, and it stays", async ({ page }) => {
  await setDay(page, 10);
  const world = await seedManuscriptWorld(page, "Schreibgarten", BOOK);
  await writeAtTheEnd(page, " wort".repeat(99));
  await openChapters(page);
  await expect(page.getByRole("button", { name: "Papierkorb" })).toBeVisible();
  await expect(small(page)).toHaveCount(0);
  if ((page.viewportSize()?.width ?? 0) < 720) await page.keyboard.press("Escape");
  await writeAtTheEnd(page, " ende");
  await openChapters(page);
  await expect(small(page)).toHaveAccessibleName(
    "Schreibgarten: 1 Tag gewachsen. Heute ist etwas gewachsen.",
  );
  await small(page).click();
  await expect(large(page).getByText(/^1 Tag gewachsen/)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(large(page)).toHaveCount(0);
  await expect(small(page)).toBeFocused();
  await small(page).click();
  await large(page).getByRole("button", { name: "Tagesminimum ändern" }).click();
  await expect(page.getByLabel("Tagesminimum für den Garten")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(small(page)).toBeFocused();

  await expect
    .poll(async () => {
      const answer = await page.request.get(`/api/manuscript?world=${world.id}`);
      return (await answer.json()).payload.writingDays;
    })
    .toEqual({ "2026-03-10": 100 });
  await page.reload();
  await openChapters(page);
  await expect(small(page)).toHaveAccessibleName(/1 Tag gewachsen/);
});

test("It rests on the third day after, and the first word wakes it", async ({ page }) => {
  await setDay(page, 12);
  await seedManuscriptWorld(page, "Schreibgarten", grown(9, 10));
  await openChapters(page);
  await expect(small(page)).toHaveAccessibleName(
    "Schreibgarten: 2 Tage gewachsen. Noch 100 Wörter, dann wächst etwas.",
  );
  await setDay(page, 13);
  await page.reload();
  await openChapters(page);
  await expect(small(page)).toHaveAccessibleName(
    "Schreibgarten: 2 Tage gewachsen. Der Garten ruht.",
  );
  // Its place was kept: the drawing makes it no higher.
  const slot = page.locator(".garden-slot");
  expect(await slot.evaluate((element) => element.getBoundingClientRect().height)).toBeCloseTo(
    await slot.evaluate((element) => Number.parseFloat(getComputedStyle(element).minHeight)),
    0,
  );
  if ((page.viewportSize()?.width ?? 0) < 720) await page.keyboard.press("Escape");
  await writeAtTheEnd(page, " Dann");
  await openChapters(page);
  await expect(small(page)).toHaveAccessibleName(
    "Schreibgarten: 2 Tage gewachsen. Noch 99 Wörter, dann wächst etwas.",
  );
});

test("A hundred days, a kept one and a raised minimum are counted as written", async ({ page }) => {
  const { writingGarden: garden } = buildExampleWorld("de", { include: ["edge"] });
  if (!garden) throw new Error("The check part describes no writing garden.");
  const { today, ...record } = garden;
  await page.clock.setFixedTime(new Date(`${today}T12:00:00`));
  await seedManuscriptWorld(page, "Schreibgarten", { ...BOOK, ...record });
  await openChapters(page);
  await expect(small(page)).toHaveAccessibleName(
    "Schreibgarten: 100 Tage gewachsen. Noch 200 Wörter, dann wächst etwas.",
  );
});

test("Menu and palette open it before anything has grown, and give the focus back", async ({
  page,
}) => {
  await seedManuscriptWorld(page, "Schreibgarten", BOOK);
  const menu = await openToolbarOverflow(page, "Manuskript", "Schreibgarten");
  await expect(large(page).getByText(/^Hier wächst etwas/)).toBeVisible();
  await large(page).getByRole("button", { name: "Tagesminimum ändern" }).click();
  await expect(page.getByLabel("Tagesminimum für den Garten")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeFocused();

  await text(page).click();
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByLabel("Suchbegriff").fill("Schreibgarten");
  await page.getByRole("option", { name: /Schreibgarten/ }).click();
  await large(page).getByRole("button", { name: "Tagesminimum ändern" }).click();
  const goals = page.getByRole("dialog", { name: "Schreibziele", exact: true });
  await expect(goals.getByLabel("Tagesminimum für den Garten")).toBeFocused();
  await expect(large(page)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(goals).toHaveCount(0);
  await expect(text(page)).toBeFocused();
});

test("Nothing of the garden is asked for before the text of the book is there", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "wide", "What is loaded does not depend on the window.");
  await setDay(page, 11);
  const world = await seedManuscriptWorld(page, "Schreibgarten", grown(10), { open: false });
  const garden = /SmallGarden|GardenDialog|gardenText/;
  const asked: string[] = [];
  page.on("request", (request) => {
    if (garden.test(request.url())) asked.push(request.url());
  });
  let arrive = () => {};
  const held = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  await page.route(/\/api\/manuscript\?/, async (route) => {
    await held;
    await route.continue();
  });
  const book = page.waitForRequest(/\/api\/manuscript\?/);
  await page.goto(`/?world=${world.id}`);
  await book;
  // Long enough for everything the page asks for by itself.
  await page.waitForLoadState("load");
  await page.waitForTimeout(1500);
  expect(asked).toEqual([]);
  arrive();
  await openChapters(page);
  await expect(small(page)).toBeVisible();
  expect(asked).not.toEqual([]);
});

for (const [width, height, shown] of [
  [667, 375, false],
  [844, 390, false],
  [390, 640, true],
  [1280, 620, true],
  [1366, 650, true],
] as const)
  test(`The chapters keep their room in a window of ${width} x ${height}`, async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "wide", "The spec sets the size of the window itself.");
    await setDay(page, 11);
    const chapters = Array.from({ length: 30 }, (_, at) => ({
      id: `c${at}`,
      title: `Kapitel Nummer ${at + 1}`,
      body: "Ein Satz.",
      note: "",
    }));
    const world = await seedManuscriptWorld(
      page,
      "Schreibgarten",
      { ...grown(10), chapters },
      { open: false },
    );
    await page.setViewportSize({ width, height });
    await page.goto(`/?world=${world.id}`);
    await openChapters(page);
    if (shown) await expect(small(page)).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("button", { name: "Papierkorb" })).toBeInViewport({ ratio: 1 });
    await expect(small(page)).toHaveCount(shown ? 1 : 0);
    const list = page.getByRole("list", { name: "Kapitelstruktur" }).first();
    const room = await list.evaluate((element) => element.clientHeight);
    expect(room).toBeGreaterThanOrEqual(shown ? 160 : 40);
    await testInfo.attach(`garden-room-${width}x${height}`, {
      body: await page.screenshot(),
      contentType: "image/png",
    });
    await page
      .getByRole("button", { name: /Kapitel Nummer 30/ })
      .first()
      .click();
    await expect(text(page)).toBeVisible();
  });

test("The goal of the day and the garden say two different things", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "wide", "Only there both are visible at once.");
  await setDay(page, 11);
  const book = grown(10);
  await seedManuscriptWorld(page, "Schreibgarten", {
    ...book,
    writingGoal: { dailyWords: 500 },
    writingDays: { ...book.writingDays, "2026-03-11": 40 },
  });
  await openChapters(page);
  await expect(page.locator(".status-bar")).toContainText("Heute 40 von 500 Wörtern");
  await expect(small(page)).toContainText("Noch 60 Wörter, dann wächst etwas.");
  await expect(small(page)).not.toContainText("Heute");

  await page
    .getByRole("toolbar", { name: "Manuskript" })
    .getByRole("button", { name: "Fokus", exact: true })
    .click();
  await expect(small(page)).toHaveCount(0);
  await expect(text(page)).toBeVisible();
});

for (const [language, title, chapters] of [
  ["de", "Schreibgarten", "Kapitel"],
  ["en", "Writing garden", "Chapters"],
] as const)
  for (const [width, day] of [
    [320, 23],
    [390, 23],
    [320, 28],
    // Beside the text the list is narrower than on a phone.
    [1280, 23],
  ] as const)
    for (const theme of ["light", "dark"] as const)
      test(`Nothing of the garden is cut off at ${width} px, ${day === 28 ? "at rest" : "awake"}, ${language}, ${theme}`, async ({
        page,
      }, testInfo) => {
        test.skip(
          testInfo.project.name !== "wide",
          "The spec sets the width of the window itself.",
        );
        await page.addInitScript(
          ([locale, scheme]) => {
            localStorage.setItem("quiltor-interface-language", locale);
            localStorage.setItem("quiltor-theme", scheme);
          },
          [language, theme],
        );
        await setDay(page, day);
        const world = await seedManuscriptWorld(
          page,
          "Schreibgarten",
          grown(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22),
          { open: false },
        );
        // High enough for the list and the garden; a lower window leaves the garden out.
        await page.setViewportSize({ width, height: 844 });
        await page.goto(`/?world=${world.id}`);
        const toggle = page.getByRole("button", { name: chapters, exact: true }).first();
        await toggle.waitFor();
        if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
        const button = page.getByRole("button", { name: new RegExp(`^${title}: `) });
        await expect(button).toBeVisible();
        const picture = async (name: string) =>
          testInfo.attach(`garden-${name}-${width}-${day}-${language}-${theme}`, {
            body: await page.screenshot(),
            contentType: "image/png",
          });
        const cut = () =>
          page.evaluate(() =>
            [
              ...document.querySelectorAll<HTMLElement>(
                ".garden-slot *, .garden-view, .garden-view *",
              ),
            ]
              .filter((part) => {
                const box = part.getBoundingClientRect();
                return (
                  box.width > 1 &&
                  (box.left < 0 ||
                    box.right > window.innerWidth + 1 ||
                    // Cut by its own frame.
                    (part.clientWidth > 0 && part.scrollWidth > part.clientWidth))
                );
              })
              .map((part) => part.outerHTML.slice(0, 80)),
          );
        expect(await cut()).toEqual([]);
        await picture("small");
        await button.click();
        const dialog = page.getByRole("dialog", { name: title, exact: true });
        await expect(dialog.getByRole("img")).toBeVisible();
        expect(await cut()).toEqual([]);
        expect(await dialog.evaluate((part) => part.scrollWidth - part.clientWidth)).toBe(0);
        await picture("large");
        await page.keyboard.press("Escape");
        await expect(button).toBeFocused();
      });

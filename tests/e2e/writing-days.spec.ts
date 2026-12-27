import type { Page } from "@playwright/test";
import type { Manuscript } from "../../packages/client/src/modules/manuscript";
import { seedManuscriptWorld } from "./support/seed";
import { expect, test } from "./support/world-fixture";

// T-204: the words written today, in the status line and after a reload.

const BOOK: Manuscript = {
  chapters: [{ id: "c1", title: "Die Ankunft", body: "Der Morgen lag still.", note: "" }],
};

const entries = (page: Page) => page.locator(".status-bar .status-bar__item");
const today = (page: Page) => entries(page).filter({ hasText: /^(Heute|Today)/ });
/** The day as the page has it: its time zone may be another one than that of the test. */
const calendarDay = (page: Page) =>
  page.evaluate(() => {
    const now = new Date();
    const two = (part: number) => String(part).padStart(2, "0");
    return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
  });

test("What is written today is shown last, and first with a goal of the day", async ({ page }) => {
  const world = await seedManuscriptWorld(page, "Schreibtage", BOOK);
  await expect(entries(page)).toHaveCount(3);
  const stored = async () => {
    const answer = await page.request.get(`/api/manuscript?world=${world.id}`);
    return (await answer.json()).payload.writingDays;
  };

  const text = page.getByLabel("Kapiteltext");
  await text.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.type(" Dann");
  await expect(entries(page).last()).toHaveText("Heute 1 Wort");
  await page.keyboard.type(" kam Wind");
  await expect(entries(page).last()).toHaveText("Heute 3 Wörter");
  await expect.poll(stored).toEqual({ [await calendarDay(page)]: 3 });

  await page.keyboard.press("ControlOrMeta+k");
  await page.getByLabel("Suchbegriff").fill("Schreibziele");
  await page.getByRole("option", { name: /Schreibziele/ }).click();
  const goals = page.getByRole("dialog", { name: "Schreibziele", exact: true });
  await goals.getByLabel("Wörter pro Tag").fill("500");
  await goals.getByLabel("Wörter pro Tag").press("Enter");
  await expect(goals.getByRole("progressbar", { name: "Heute geschrieben" })).toHaveAttribute(
    "aria-valuetext",
    "3 von 500 Wörtern (0 %)",
  );
  await page.keyboard.press("Escape");
  await expect(entries(page).first()).toHaveText("Heute 3 von 500 Wörtern");

  await expect
    .poll(async () => {
      const answer = await page.request.get(`/api/manuscript?world=${world.id}`);
      return (await answer.json()).payload.writingGoal;
    })
    .toEqual({ dailyWords: 500 });
  await page.reload();
  await expect(entries(page).first()).toHaveText("Heute 3 von 500 Wörtern");
});

for (const [language, label] of [
  ["de", "Kapiteltext"],
  ["en", "Chapter text"],
] as const)
  for (const width of [320, 390])
    test(`Count and goal of today are readable at ${width} px, ${language}`, async ({
      page,
    }, testInfo) => {
      test.skip(testInfo.project.name !== "wide", "The spec sets the width of the window itself.");
      await page.addInitScript(
        (locale) => localStorage.setItem("quiltor-interface-language", locale),
        language,
      );
      const world = await seedManuscriptWorld(
        page,
        "Schreibtage",
        {
          ...BOOK,
          writingGoal: { dailyWords: 20_000 },
          writingDays: { [await calendarDay(page)]: 12_345 },
        },
        { open: false },
      );
      await page.setViewportSize({ width, height: 640 });
      await page.goto(`/?world=${world.id}`);
      await page.getByLabel(label).waitFor();
      await expect(today(page)).toHaveText(/12.345.*20.000/);
      const seen = await today(page).evaluate((entry) => {
        const text = entry.querySelector(".status-bar__label") as HTMLElement;
        const { left, right } = entry.getBoundingClientRect();
        return {
          inside: left >= 0 && right <= window.innerWidth,
          whole: text.scrollWidth <= text.clientWidth,
        };
      });
      expect(seen).toEqual({ inside: true, whole: true });
      await testInfo.attach(`today-${language}-${width}`, {
        body: await page.locator(".status-bar").screenshot(),
        contentType: "image/png",
      });
    });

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
  const details = page
    .getByRole("toolbar", { name: "Manuskript" })
    .getByRole("button", { name: "Details", exact: true });
  // The button also closes them; before the page is there nothing says which of the two it does.
  await details.waitFor();
  if (!(await chapterGoal(page).isVisible())) await details.click();
  await expect(chapterGoal(page)).toBeVisible();
}

/** The order of the parts in a date field: the browser decides it, not the page. */
async function dateParts(page: Page) {
  const probe = await page.context().newPage();
  await probe.setContent('<button>vor</button><input type="date" value="2001-02-03">');
  await probe.getByRole("button").focus();
  const value = async () => (await probe.locator("input").inputValue()).split("-");
  const order: string[] = [];
  for (let step = 0; step < 3; step += 1) {
    const before = await value();
    await probe.keyboard.press("Tab");
    await probe.keyboard.press("ArrowUp");
    const changed = (await value()).findIndex((digits, at) => digits !== before[at]);
    order.push(["year", "month", "day"][changed]);
  }
  await probe.close();
  return order;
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
  // Many steps: a loaded machine takes longer than the usual limit.
  test.slow();
  // With a second chapter in the book its bar and that of the chapter differ.
  const second = { id: "c3", title: "Der Hafen", body: "Zwei Wörter.", note: "" };
  const world = await seedManuscriptWorld(page, "Schreibziele", {
    chapters: [...BOOK.chapters, second],
  });
  const words = page.locator(".status-bar").getByText(/Wörter/);
  await expect(words).toHaveText("9 Wörter gesamt");

  const trigger = await openToolbarOverflow(page, "Manuskript", "Schreibziele");
  await bookGoal(page).fill("5");
  await bookGoal(page).press("Enter");
  const bar = goals(page).getByRole("progressbar");
  await expect(bar).toHaveAttribute("aria-valuetext", "9 von 5 Wörtern (180 %)");
  await closeInto(page, trigger);
  await expect(words).toHaveText("9 von 5 Wörtern");
  await openDetails(page);
  await chapterGoal(page).fill("2.000");
  await chapterGoal(page).blur();
  await expect
    .poll(() => stored(page, world.id))
    .toEqual({
      book: { wordTarget: 5 },
      chapter: 2000,
    });

  await page.reload();
  await expect(words).toHaveText("9 von 5 Wörtern");
  await openDetails(page);
  await expect(chapterGoal(page)).toHaveValue("2000");
  await expect(page.getByRole("progressbar", { name: "Fortschritt des Kapitels" })).toHaveAttribute(
    "aria-valuetext",
    "7 von 2.000 Wörtern (0 %)",
  );
  await chapterGoal(page).fill("3000");
  await chapterGoal(page).press("Enter");
  await expect.poll(() => stored(page, world.id)).toMatchObject({ chapter: 3000 });

  await page.reload();
  await openDetails(page);
  await expect(chapterGoal(page)).toHaveValue("3000");
  await chapterGoal(page).fill("");
  const button = page.getByRole("button", { name: "Schreibziele für das Buch" });
  await button.click();
  await expect(bookGoal(page)).toHaveValue("5");
  await bookGoal(page).fill("");
  // Closed with the cursor still in the field.
  await closeInto(page, button);
  await expect.poll(() => stored(page, world.id)).toEqual({ book: undefined, chapter: undefined });

  await page.reload();
  await expect(words).toHaveText("9 Wörter gesamt");
  await openDetails(page);
  await expect(chapterGoal(page)).toHaveValue("");
});

test("A goal is kept when a chapter is dragged straight from its field", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "wide", "Only there list and details stand side by side.");
  const world = await seedManuscriptWorld(page, "Schreibziele", {
    chapters: [...BOOK.chapters, { id: "c3", title: "Der Hafen", body: "Zwei Wörter.", note: "" }],
  });
  await openDetails(page);
  await chapterGoal(page).fill("2000");
  await page
    .getByRole("button", { name: /^\d+ Der Hafen/ })
    .dragTo(page.getByRole("button", { name: /^\d+ Die Ankunft/ }), {
      targetPosition: { x: 20, y: 3 },
    });
  await expect(page.getByRole("progressbar", { name: "Fortschritt des Kapitels" })).toBeVisible();
  await expect
    .poll(async () => {
      const answer = await page.request.get(`/api/manuscript?world=${world.id}`);
      const { chapters } = (await answer.json()).payload;
      return chapters.map((item: { id: string; wordTarget?: number }) => [
        item.id,
        item.wordTarget,
      ]);
    })
    // Moved, so this was a drag, and with its goal.
    .toEqual([
      ["c3", undefined],
      ["c1", 2000],
      ["c2", undefined],
    ]);
});

test("Keys one after another leave the goal alone until the field is left", async ({ page }) => {
  const world = await seedManuscriptWorld(page, "Schreibziele", {
    ...BOOK,
    writingGoal: { wordTarget: 80_000 },
  });
  const trigger = await openToolbarOverflow(page, "Manuskript", "Schreibziele");
  const bar = goals(page).getByRole("progressbar");
  for (const [keys, message] of [
    ["1.5", /ganze Zahl/],
    ["100000000", /ganze Zahl/],
  ] as const) {
    await bookGoal(page).fill("");
    await bookGoal(page).pressSequentially(keys);
    await expect(bar).toHaveAttribute("aria-valuetext", "7 von 80.000 Wörtern (0 %)");
    await bookGoal(page).press("Enter");
    await expect(goals(page).getByText(message)).toBeVisible();
    await expect(bar).toHaveAttribute("aria-valuetext", "7 von 80.000 Wörtern (0 %)");
  }
  await bookGoal(page).fill("");
  await bookGoal(page).pressSequentially("90.000");
  await closeInto(page, trigger);
  await expect.poll(() => stored(page, world.id)).toMatchObject({ book: { wordTarget: 90_000 } });
});

test("A due date is typed, kept while it is half typed, and taken away", async ({
  page,
}, testInfo) => {
  // Many steps: a loaded machine takes longer than the usual limit.
  test.slow();
  test.skip(testInfo.project.name !== "wide", "The keys do not depend on the window.");
  const world = await seedManuscriptWorld(page, "Schreibziele", {
    ...BOOK,
    writingGoal: { wordTarget: 80_000 },
  });
  const trigger = await openToolbarOverflow(page, "Manuskript", "Schreibziele");
  const date = goals(page).getByLabel("Fertig bis");
  const said = goals(page).getByRole("status");
  const book = async () => (await stored(page, world.id)).book;
  const parts = await dateParts(page);
  expect([...parts].sort()).toEqual(["day", "month", "year"]);
  const part = async (name: "day" | "month" | "year") => {
    // From the start of the field, whatever part had the focus before.
    await goals(page).getByLabel("Wörter pro Tag").focus();
    for (let step = 0; step <= parts.indexOf(name); step += 1) await page.keyboard.press("Tab");
    await expect(date).toBeFocused();
  };
  // Past its last part the focus goes on in the dialog, and backward through all of it.
  await goals(page).getByLabel("Wörter pro Tag").focus();
  const dateStops = async (key: string) => {
    let stops = 0;
    for (; stops < 6; stops += 1) {
      await page.keyboard.press(key);
      if (!(await date.evaluate((element) => element === document.activeElement))) break;
    }
    return stops;
  };
  expect(await dateStops("Tab")).toBeGreaterThanOrEqual(3);
  await expect(goals(page).getByLabel("Tagesminimum für den Garten")).toBeFocused();
  expect(await dateStops("Shift+Tab")).toBeGreaterThanOrEqual(3);
  await expect(goals(page).getByLabel("Wörter pro Tag")).toBeFocused();

  await part("day");
  await page.keyboard.type("31");
  await part("month");
  await page.keyboard.type("12");
  await part("year");
  await page.keyboard.type("2099");
  await expect(date).toHaveValue("2099-12-31");
  // Not announced before the field is left.
  await expect(said).toBeEmpty();
  await date.press("Enter");
  await expect(said).toHaveText(/Nötig sind .* Wörter pro/);
  const set = { wordTarget: 80_000, dueDate: "2099-12-31" };
  await expect.poll(book).toEqual(set);

  await part("day");
  await page.keyboard.press("Backspace");
  await date.press("Enter");
  await expect(goals(page).getByText("Das Datum ist nicht vollständig.")).toBeVisible();
  await expect(said).toHaveText(/Nötig sind .* Wörter pro/);
  await closeInto(page, trigger);
  await page.reload();
  await expect.poll(book).toEqual(set);

  const again = await openToolbarOverflow(page, "Manuskript", "Schreibziele");
  await expect(date).toHaveValue("2099-12-31");
  for (const name of ["day", "month", "year"] as const) {
    await part(name);
    await page.keyboard.press("Backspace");
  }
  await closeInto(page, again);
  await expect.poll(book).toEqual({ wordTarget: 80_000 });
  await page.reload();
  await openToolbarOverflow(page, "Manuskript", "Schreibziele");
  await expect(date).toHaveValue("");
});

test("A chapter with a goal keeps its story time and its state in the list", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "wide", "The spec sets the width of the window itself.");
  await page.setViewportSize({ width: 1440, height: 900 });
  const moment = { id: "sturm", title: "Der Morgen nach der langen Sturmnacht" };
  const book: Manuscript = {
    chapters: [
      BOOK.chapters[0],
      {
        ...BOOK.chapters[1],
        body: "wort ".repeat(800),
        wordTarget: 2000,
        storyTime: { startMomentId: moment.id },
      },
      { ...BOOK.chapters[1], id: "c3", title: "Notiz", wordTarget: 2000 },
    ],
  };
  await seedManuscriptWorld(page, "Schreibziele", book, { moments: [moment] });
  /** The parts of the row that do not show their whole text. */
  const cut = (row: Locator) =>
    row.evaluate((element) =>
      [...element.querySelectorAll<HTMLElement>(".chapter-meta > *")]
        .filter((part) => {
          const { right } = part.getBoundingClientRect();
          const frame = (part.parentElement as HTMLElement).getBoundingClientRect();
          return part.scrollWidth > part.clientWidth || right > frame.right + 0.5;
        })
        .map((part) => part.className),
    );
  const short = page.getByRole("button", { name: /Notiz 3 von 2\.000 Wörtern/ });
  await expect(short.getByText("3/2.000")).toBeVisible();
  expect(await cut(short)).toEqual([]);
  const full = page.getByRole("button", { name: /Beiseite 800 von 2\.000 Wörtern/ });
  await expect(full.getByText("Zurückgestellt")).toBeVisible();
  await expect(full.getByText(moment.title)).toBeVisible();
  expect(await cut(full)).not.toContain("chapter-set-aside");
});

test("The minimum of the garden is typed, never empty, and survives a reload", async ({ page }) => {
  const world = await seedManuscriptWorld(page, "Schreibziele", BOOK);
  const minimum = goals(page).getByLabel("Tagesminimum für den Garten");
  const garden = async () => {
    const answer = await page.request.get(`/api/manuscript?world=${world.id}`);
    return (await answer.json()).payload.writingGarden;
  };
  await openToolbarOverflow(page, "Manuskript", "Schreibziele");
  await expect(minimum).toHaveValue("100");
  await minimum.fill("");
  await minimum.press("Enter");
  await expect(
    goals(page).getByText("Bitte gib eine ganze Zahl von 1 bis 100.000 ein."),
  ).toBeVisible();
  await minimum.fill("250");
  await minimum.press("Enter");
  await expect
    .poll(garden)
    .toEqual({ minimums: [{ from: expect.stringMatching(/^\d{4}-\d\d-\d\d$/), words: 250 }] });
  await page.reload();
  await openToolbarOverflow(page, "Manuskript", "Schreibziele");
  await expect(minimum).toHaveValue("250");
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
      await dialog.getByLabel(label).press("Enter");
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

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

/** A name with its link, and a word to replace. */
const LINKED: Manuscript = {
  chapters: [
    {
      id: "c1",
      title: "Der Hafen",
      body: "Herr Kern wartet.",
      note: "",
      mentions: [
        {
          id: "m1",
          elementId: "kern",
          from: 5,
          to: 9,
          surface: "Kern",
          source: "helper",
          confidence: 1,
        },
      ],
    },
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
  await expect(
    bar(page).getByRole("button", { name: "Alle im Kapitel ersetzen (0)" }),
  ).toBeDisabled();
  await expect(searchField(page)).toBeFocused();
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
    .getByText("Herr")
    .first()
    // The first word of the line.
    .dblclick({ position: { x: 4, y: 8 } });
  await openToolbarOverflow(page, "Manuskript");
  await page.getByRole("menuitem", { name: /Suchen und ersetzen/ }).click();
  await expect(searchField(page)).toBeFocused();
  await expect(searchField(page)).toHaveValue("Herr");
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

test("From the palette the bar keeps the selected word, and the caret its place", async ({
  page,
}) => {
  const world = await seedManuscriptWorld(page, "Ersetzen", BOOK);
  await text(page).click();
  // Behind "Herr Kern", then the word.
  await page.keyboard.press("ControlOrMeta+Home");
  for (let step = 0; step < 9; step += 1) await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Shift+ArrowLeft");
  await page.keyboard.press("Shift+ArrowLeft");
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe("rn");
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByLabel("Suchbegriff").fill("ersetzen");
  await page.keyboard.press("Enter");
  await expect(searchField(page)).toBeFocused();
  await expect(searchField(page)).toHaveValue("rn");
  await searchField(page).fill("");
  await page.keyboard.press("Escape");
  await expect(bar(page)).toHaveCount(0);
  await expect(text(page)).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.type("x");
  await expect
    .poll(async () => (await saved(page, world.id)).body)
    .toBe(BODY.replace("Kern", "Kernx"));
});

test("A redraw while the palette loads does not widen the selected word", async ({ page }) => {
  let arrive = () => {};
  const held = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  await page.route(/\/assets\/SearchDialog-[^/]*\.js/, async (route) => {
    await held;
    await route.continue();
  });
  await seedManuscriptWorld(page, "Neu gezeichnet", BOOK);
  await text(page).click();
  await page.keyboard.press("ControlOrMeta+Home");
  for (let step = 0; step < 9; step += 1) await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Shift+ArrowLeft");
  await page.keyboard.press("Shift+ArrowLeft");
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe("rn");
  await page.keyboard.press("ControlOrMeta+k");
  await expect(text(page)).not.toBeFocused();
  // What a hint does that arrives now: its redraw moves one end to the start of the text.
  // Through the range: `extend` would take the focus too, and the palette would close.
  await page.evaluate(() => {
    const line = document.querySelector('[aria-label="Kapiteltext"] .cm-line');
    if (line) document.getSelection()?.getRangeAt(0).setStart(line, 0);
  });
  arrive();
  await page.getByLabel("Suchbegriff").fill("ersetzen");
  await page.keyboard.press("Enter");
  await expect(searchField(page)).toBeFocused();
  await expect(searchField(page)).toHaveValue("rn");
});

for (const [dialog, keys, opened] of [
  ["SearchDialog", "ControlOrMeta+k", "Suchbegriff"],
  ["VersionsDialog", "ControlOrMeta+Shift+s", "Versionen"],
] as const)
  test(`Nothing typed while ${dialog} loads goes into the text`, async ({ page }) => {
    let arrive = () => {};
    const held = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    let asked = false;
    await page.route(new RegExp(`/assets/${dialog}-[^/]*\\.js`), async (route) => {
      asked = true;
      await held;
      await route.continue();
    });
    const world = await seedManuscriptWorld(page, "Ersetzen", BOOK);
    await text(page)
      .getByText("Herr Lau", { exact: true })
      .dblclick({ position: { x: 4, y: 8 } });
    await expect(text(page)).toBeFocused();
    await page.keyboard.press(keys);
    await page.keyboard.type("hafen");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Enter");
    expect(asked).toBe(true);
    await expect(text(page)).not.toBeFocused();
    await expect(text(page)).toContainText(BODY);
    arrive();
    await expect(
      dialog === "SearchDialog"
        ? page.getByLabel(opened)
        : page.getByRole("dialog", { name: opened }).first(),
    ).toBeVisible();
    await expect(text(page)).toContainText(BODY);
    // The focus goes back to the word that was selected.
    await page.keyboard.press("Escape");
    await expect(text(page)).toBeFocused();
    await page.keyboard.type("Frau");
    await expect
      .poll(async () => (await saved(page, world.id)).body)
      .toBe(BODY.replace("Herr Lau", "Frau Lau"));
  });

test("A click into the text while the palette loads goes on with writing", async ({ page }) => {
  let arrive = () => {};
  const held = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  let came = false;
  await page.route(/\/assets\/SearchDialog-[^/]*\.js/, async (route) => {
    await held;
    await route.continue();
    came = true;
  });
  await seedManuscriptWorld(page, "Ersetzen", BOOK);
  await text(page).click();
  const waiting = page.getByRole("dialog", { name: "Lade …" });
  await page.keyboard.press("ControlOrMeta+k");
  await expect(waiting).toBeFocused();
  // Escape closes only the waiting, and the text has the focus again.
  await page.keyboard.press("Escape");
  await expect(waiting).toHaveCount(0);
  await expect(text(page)).toBeFocused();
  await page.keyboard.press("ControlOrMeta+k");
  await expect(waiting).toBeFocused();
  await text(page).click();
  await expect(waiting).toHaveCount(0);
  await expect(text(page)).toBeFocused();
  await page.keyboard.press("ControlOrMeta+Home");
  await page.keyboard.type("Oh ");
  await expect(text(page)).toContainText(`Oh ${BODY}`);
  arrive();
  await expect.poll(() => came).toBe(true);
  await page.keyboard.type("ja ");
  await expect(text(page)).toContainText(`Oh ja ${BODY}`);
  await expect(page.getByLabel("Suchbegriff")).toHaveCount(0);
  await expect(text(page)).toBeFocused();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(text(page)).not.toContainText("ja");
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
    const world = await seedManuscriptWorld(page, "Ersetzen", LINKED, {
      open: false,
      elements: [{ id: "kern", name: "Kern" }],
    });
    await page.goto(`/?world=${world.id}`);
    await page.getByLabel(language === "de" ? "Kapiteltext" : "Chapter text").click();
    await pressReplace(page);
    const search = page.getByRole("search", { name: label });
    // A replacement for the outcome and its undo, then a linked hit for the tick and the warning.
    await search.getByRole("textbox").first().fill("wartet");
    await search.getByRole("textbox").last().fill("steht");
    const german = language === "de";
    const all = german ? /^Alle im Kapitel ersetzen/ : /^Replace all in the chapter/;
    await search.getByRole("button", { name: all }).click();
    const undo = german ? "Ersetzen rückgängig machen" : "Undo replace";
    await expect(search.getByRole("button", { name: undo })).toBeVisible();
    await search.getByRole("textbox").first().fill("Kern");
    await search.getByRole("textbox").first().press("Enter");
    await expect(search.getByRole("checkbox")).toHaveCount(3);
    await expect(search.locator("p")).toBeVisible();
    const box = await search.boundingBox();
    expect(box?.height).toBeLessThanOrEqual(640 * 0.45 + 1);
    const cut = await search.evaluate((element) =>
      [...element.querySelectorAll<HTMLElement>("*")]
        .filter((part) => {
          const { left, right, width } = part.getBoundingClientRect();
          const label = part.matches(".ui-button__label") && part.scrollWidth > part.clientWidth;
          return label || (width > 1 && (left < 0 || right > window.innerWidth));
        })
        .map((part) => part.className),
    );
    expect(cut).toEqual([]);
    await testInfo.attach(`replace-${language}`, {
      body: await page.screenshot(),
      contentType: "image/png",
    });
  });

test("Every button of the bar can be reached in a window of 320 x 256", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "compact", "The size of a phone, or of 400 % zoom.");
  await page.setViewportSize({ width: 320, height: 256 });
  await seedManuscriptWorld(page, "Ersetzen", BOOK);
  await text(page).click();
  await pressReplace(page);
  await searchField(page).fill("Herr ");
  expect((await bar(page).boundingBox())?.height).toBeLessThanOrEqual(256 * 0.45 + 1);
  const all = bar(page).getByRole("button", { name: "Alle im Kapitel ersetzen (3)" });
  await all.scrollIntoViewIfNeeded();
  await expect(all).toBeInViewport({ ratio: 0.95 });
  await all.click();
  await expect(text(page)).toHaveText("Kern ging. Lau und  Tor kamen.");
  const undo = bar(page).getByRole("button", { name: "Ersetzen rückgängig machen" });
  await undo.scrollIntoViewIfNeeded();
  await expect(undo).toBeInViewport({ ratio: 0.95 });
  await undo.click();
  await expect(text(page)).toHaveText(BODY);
});

test("The hit is seen between the bar and the keyboard of a phone", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "compact", "Only a phone has such a keyboard.");
  // So high that a line in the center of the editor lies behind it.
  const keyboard = 400;
  const lines = Array.from({ length: 60 }, (_, at) =>
    at === 40 ? "Hier steht das Tor." : `Zeile ${at}.`,
  );
  await seedManuscriptWorld(page, "Ersetzen", {
    chapters: [{ id: "c1", title: "Lang", body: lines.join("\n"), note: "" }],
  });
  await text(page).click();
  await pressReplace(page);
  await expect(searchField(page)).toBeFocused();
  // It comes up once the field has the focus. It covers the page and leaves its size alone; only
  // the visual viewport shrinks.
  await page.evaluate((height) => {
    const viewport = window.visualViewport as VisualViewport;
    Object.defineProperty(viewport, "height", { get: () => window.innerHeight - height });
    viewport.dispatchEvent(new Event("resize"));
  }, keyboard);
  await searchField(page).fill("Tor");
  await searchField(page).press("Enter");
  const hit = page.locator(".text-search-match").first();
  await expect(hit).toBeVisible();
  const free = async () => {
    const [found, above] = [await hit.boundingBox(), await bar(page).boundingBox()];
    const height = page.viewportSize()?.height ?? 0;
    if (!found || !above) return false;
    return found.y >= above.y + above.height && found.y + found.height <= height - keyboard;
  };
  await expect.poll(free).toBe(true);
});

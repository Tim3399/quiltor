import type { Page } from "@playwright/test";
import type { Manuscript } from "../../packages/client/src/modules/manuscript";
import { seedManuscriptWorld } from "./support/seed";
import { expect, test } from "./support/world-fixture";

// T-204: search and replace in all chapters, with the version that is kept before it.

const BOOK: Manuscript = {
  chapters: [
    { id: "c1", title: "Die Ankunft", body: "Das Tor stand auf. Kein Tor war zu.", note: "" },
    { id: "c2", title: "Der Hafen", body: "Am Tor wartet Mara.", note: "" },
    { id: "c3", title: "Skizze", body: "Noch ein Tor.", note: "", inBook: false },
  ],
};
const bodies = async (page: Page, world: string) => {
  const answer = await page.request.get(`/api/manuscript?world=${world}`);
  return (await answer.json()).payload.chapters.map(({ body }: { body: string }) => body);
};
const versions = async (page: Page, world: string) => {
  const answer = await page.request.get(`/api/history?world=${world}`);
  // The kept ones: a save may leave an automatic version beside them at any moment.
  const { commits } = (await answer.json()) as { commits: { kind: string; subject: string }[] };
  return commits.filter(({ kind }) => kind !== "automatic").map(({ subject }) => subject);
};

async function openBar(page: Page, query: string, replacement: string, locale = "de") {
  const german = locale === "de";
  await page.getByLabel(german ? "Kapiteltext" : "Chapter text").click();
  // The page reads the platform from the navigator, as the shortcut does.
  const apple = await page.evaluate(() => /Mac/i.test(navigator.platform));
  await page.keyboard.press(apple ? "Meta+Shift+h" : "Control+h");
  const fields = page.getByRole("search").getByRole("textbox");
  await fields.first().fill(query);
  await fields.nth(1).fill(replacement);
}

async function openDialog(page: Page, query: string, replacement: string, locale = "de") {
  await openBar(page, query, replacement, locale);
  return showDialog(page, locale);
}

async function showDialog(page: Page, locale = "de") {
  const german = locale === "de";
  await page
    .getByRole("button", { name: german ? "Im ganzen Buch …" : "In the whole book …" })
    .click();
  return page.getByRole("dialog", {
    name: german ? "Im ganzen Buch ersetzen" : "Replace in the whole book",
  });
}

test("A replace in the book keeps a version first, and one undo takes all of it back", async ({
  page,
}) => {
  const world = await seedManuscriptWorld(page, "Ersetzen im Buch", BOOK);
  const before = await bodies(page, world.id);
  // Held by hand: the state is a version already, and the replace finds no change to keep.
  const held = await page.request.post("/api/backup", {
    data: { worldId: world.id, message: "Erste Fassung" },
  });
  expect(held.ok(), await held.text()).toBe(true);

  const dialog = await openDialog(page, "Tor", "Portal");
  await expect(dialog.getByText("Treffer: 4 · Kapitel: 3 · ausgewählt: 4")).toBeVisible();
  await dialog.getByRole("checkbox", { name: /^Noch ein/ }).uncheck();
  await dialog.getByRole("button", { name: "Ausgewählte ersetzen (3)" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByLabel("Kapiteltext")).toBeFocused();
  const after = ["Das Portal stand auf. Kein Portal war zu.", "Am Portal wartet Mara.", before[2]];
  await expect(page.getByLabel("Kapiteltext")).toHaveText(after[0]);
  await expect.poll(() => bodies(page, world.id)).toEqual(after);
  expect(await versions(page, world.id)).toEqual(["Erste Fassung"]);
  await expect(page.getByText(/Der Stand davor war schon als Version festgehalten/)).toBeVisible();

  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.getByLabel("Kapiteltext")).toHaveText(before[0]);
  await expect.poll(() => bodies(page, world.id)).toEqual(before);
});

test("The version kept before a replace holds the words typed a moment ago", async ({ page }) => {
  const world = await seedManuscriptWorld(page, "Ersetzen im Buch", BOOK);
  const text = page.getByLabel("Kapiteltext");
  // The bar first, so that nothing saves the words between the last key and the replace.
  await openBar(page, "Tor", "Portal");
  await text.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.type(" Das Tor blieb.");
  const dialog = await showDialog(page);
  await dialog.getByRole("button", { name: "Ausgewählte ersetzen (5)" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(text).toHaveText("Das Portal stand auf. Kein Portal war zu. Das Portal blieb.");
  expect(await versions(page, world.id)).toEqual(["Vor dem Ersetzen: „Tor“ → „Portal“"]);
  const kept = await page.request.get(
    `/api/history/chapter-comparison?world=${world.id}&ref=HEAD&chapterId=c1`,
  );
  expect(await kept.json()).toMatchObject({
    selected: { text: `${BOOK.chapters[0].body} Das Tor blieb.` },
  });
});

for (const language of ["de", "en"])
  test(`The dialog fits into 320 px, ${language}`, async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "wide", "The spec sets the width of the window itself.");
    await page.addInitScript(
      (locale) => localStorage.setItem("quiltor-interface-language", locale),
      language,
    );
    await page.setViewportSize({ width: 320, height: 640 });
    const world = await seedManuscriptWorld(page, "Ersetzen im Buch", BOOK, { open: false });
    await page.goto(`/?world=${world.id}`);
    const dialog = await openDialog(page, "Tor", "Portal", language);
    await expect(dialog.getByRole("checkbox")).toHaveCount(4);
    const cut = await dialog.evaluate((element) =>
      [...element.querySelectorAll<HTMLElement>("*")]
        .filter((part) => {
          const { left, right, width } = part.getBoundingClientRect();
          const label = part.matches(".ui-button__label") && part.scrollWidth > part.clientWidth;
          return label || (width > 1 && (left < 0 || right > window.innerWidth));
        })
        .map((part) => part.className),
    );
    expect(cut).toEqual([]);
    await testInfo.attach(`replace-in-book-${language}`, {
      body: await page.screenshot(),
      contentType: "image/png",
    });
  });

// Budget B2 of T-204: 2,000 hits, links and marks in 100 chapters with 500,000 words. A second for
// the list and one for the replace, held where the machine is known: QUILTOR_E2E_BUDGETS=1. Any
// other run says the times and checks that no row is built twice.
test("A long book lists its hits once and replaces all of them", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "wide", "The time does not depend on the window.");
  test.setTimeout(120_000);
  const filler = "und dann ging sie weiter am Wasser entlang bis es dunkel wurde ".repeat(21);
  // 20 blocks of 250 words: a name with its link, bold words, and the word to replace.
  const block = `Mara sah das Tor. ${filler.trim().split(" ").slice(0, 246).join(" ")}\n\n`;
  const at = Array.from({ length: 20 }, (_, index) => index * block.length);
  const chapters = Array.from({ length: 100 }, (_, chapter) => ({
    id: `c${chapter}`,
    title: `Kapitel ${chapter + 1}`,
    note: "",
    body: block.repeat(20),
    mentions: at.map((from) => ({
      id: `m${chapter}-${from}`,
      elementId: "mara",
      from,
      to: from + 4,
      surface: "Mara",
      source: "helper" as const,
      confidence: 1,
    })),
    marks: at.map((from) => ({ kind: "bold" as const, from: from + 13, to: from + 16 })),
  }));
  const world = await seedManuscriptWorld(
    page,
    "Langes Buch",
    { chapters },
    {
      timeout: 30_000,
      elements: [{ id: "mara", name: "Mara" }],
    },
  );

  // From the click to the next painted frame in which the result stands, measured in the page.
  await page.evaluate(() => {
    const times: number[] = [];
    const rows = new Set<Element>();
    Object.assign(window, { replaceTimes: times, replaceRows: rows });
    new MutationObserver(() => {
      for (const row of document.querySelectorAll("[role=dialog] ul input")) rows.add(row);
    }).observe(document.body, { childList: true, subtree: true });
    document.addEventListener(
      "click",
      (event) => {
        const button = (event.target as Element).closest("button");
        const opens = button?.textContent === "Im ganzen Buch …";
        const replaces = button?.textContent?.startsWith("Ausgewählte ersetzen");
        if (!opens && !replaces) return;
        let started = performance.now();
        const look = () => {
          const boxes = document.querySelectorAll("[role=dialog] ul input").length;
          const text = document.querySelector(".cm-content")?.textContent ?? "";
          // Keeping the version is not part of the budget: the clock starts anew while it runs.
          if (replaces && document.querySelector("[data-close-disabled]"))
            started = performance.now();
          if (opens ? boxes === 2000 : !boxes && text.includes("das Portal."))
            requestAnimationFrame(() => times.push(performance.now() - started));
          else requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      },
      true,
    );
  });
  const taken = (count: number) =>
    page.waitForFunction(
      (wanted) => (window as unknown as { replaceTimes: number[] }).replaceTimes.length >= wanted,
      count,
      { timeout: 60_000 },
    );
  const dialog = await openDialog(page, "Tor", "Portal");
  await taken(1);
  await dialog.getByRole("button", { name: "Ausgewählte ersetzen (2000)" }).click();
  await taken(2);
  const times = await page.evaluate(
    () => (window as unknown as { replaceTimes: number[] }).replaceTimes,
  );
  console.log(
    `replace in book: listed ${times[0].toFixed()} ms, replaced ${times[1].toFixed()} ms`,
  );
  if (process.env.QUILTOR_E2E_BUDGETS === "1") {
    expect(times[0]).toBeLessThan(1000);
    expect(times[1]).toBeLessThan(1000);
  }
  expect(
    await page.evaluate(
      () => (window as unknown as { replaceRows: Set<Element> }).replaceRows.size,
    ),
  ).toBe(2000);
  const saved = async () => (await bodies(page, world.id)) as string[];
  await expect
    .poll(async () => (await saved()).filter((body) => body.split("Portal").length === 21).length, {
      timeout: 30_000,
    })
    .toBe(100);
  // The links were there all the time: without them the budget says nothing about them.
  const answer = await page.request.get(`/api/manuscript?world=${world.id}`);
  const [first] = (await answer.json()).payload.chapters;
  expect(first.mentions).toHaveLength(20);
});

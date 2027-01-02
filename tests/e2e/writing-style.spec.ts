import type { Page } from "@playwright/test";
import { type LanguageToolStub, startLanguageToolStub } from "./support/languagetool-stub";
import { lineEndKey, lineStartKey } from "./support/line-keys";
import { seedManuscriptWorld } from "./support/seed";
import { startTestHooksServer, type TestHooksServer } from "./support/test-hooks-server";
import { test as base, expect } from "./support/world-fixture";

// The style run through a Quiltor of its own that asks a stub in place of LanguageTool: the page,
// the route, the request LanguageTool gets and the world that keeps the settings (T-199).

const body = "Er ging eben nach Hause. Das Tor wurde geöfnet, und eben schloss es sich.";

const test = base.extend<object, { tool: LanguageToolStub; ownServer: TestHooksServer }>({
  tool: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the dependencies from the pattern.
    async ({}, use) => {
      const stub = await startLanguageToolStub(
        [
          { text: "eben", rule: "FILLER_WORDS_DE", message: "Ein Füllwort." },
          { text: "wurde geöfnet", rule: "PASSIVE_SENTENCE_DE", message: "Ein Satz im Passiv." },
          {
            text: "geöfnet",
            rule: "GERMAN_SPELLER_RULE",
            category: "TYPOS",
            message: "Möglicher Tippfehler",
            replacements: ["geöffnet"],
          },
        ],
        ["FILLER_WORDS_DE", "PASSIVE_SENTENCE_DE", "TOO_LONG_SENTENCE_DE"],
      );
      await use(stub);
      await stub.stop();
    },
    { scope: "worker" },
  ],
  ownServer: [
    async ({ tool }, use) => {
      const server = await startTestHooksServer({
        env: { QUILTOR_LANGUAGETOOL_URL: tool.url, QUILTOR_LANGUAGETOOL_EXTERNAL_OPT_IN: "1" },
      });
      try {
        await use(server);
      } finally {
        await server.stop();
      }
    },
    { scope: "worker", timeout: 120_000 },
  ],
  baseURL: async ({ ownServer }, use) => use(ownServer.url),
});

const chapterText = (page: Page) => page.getByRole("textbox", { name: "Kapiteltext", exact: true });
/** The requests of the last style run by their rules; they run side by side, in no fixed order. */
const lastRun = (tool: LanguageToolStub) => {
  const [first, second] = tool.checks.slice(-2);
  return first?.enabledRules === "TOO_LONG_SENTENCE_DE"
    ? { alone: first, asked: second }
    : { alone: second, asked: first };
};
const marks = (page: Page) => chapterText(page).locator(".writing-issue");

async function openStyle(page: Page) {
  await page.getByRole("radio", { name: "Schreibhilfe", exact: true }).click();
  await page.getByRole("tab", { name: "Stil", exact: true }).click();
}

async function world(page: Page, text = body) {
  await seedManuscriptWorld(page, `Stil ${crypto.randomUUID()}`, {
    chapters: [{ id: "c1", title: "Ankunft", note: "", body: text }],
    // Every rule is on; filler words and passive are off at first.
    styleGroupsOff: [],
  });
  await expect(chapterText(page).locator(".cm-line").first()).toHaveText(text.split("\n")[0]);
}

test("a style run lists its findings by category and leads to the place", async ({
  page,
  tool,
}) => {
  await world(page);
  await openStyle(page);
  await page.getByRole("button", { name: "Stil prüfen", exact: true }).click();
  await expect(marks(page)).toHaveText(["eben", "wurde geöfnet", "eben"]);
  await expect(page.getByRole("button", { name: /^Füllwörter\s*2$/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Passiv\s*1$/ })).toBeVisible();
  const { alone, asked } = lastRun(tool);
  expect(asked?.enabledOnly).toBe("true");
  expect(asked?.level).toBe("picky");
  // The rules this LanguageTool does not know are left out.
  expect(asked?.enabledRules?.split(",").sort()).toEqual([
    "FILLER_WORDS_DE",
    "PASSIVE_SENTENCE_DE",
  ]);
  expect(alone?.enabledRules).toBe("TOO_LONG_SENTENCE_DE");

  // The list opens the finding and shows its place; the focus stays until the author goes there.
  await page.getByRole("button", { name: "eben", exact: true }).nth(1).click();
  await expect(page.getByText("Ein Füllwort.")).toBeVisible();
  // The place is shown in the next frame; asked earlier, the check would pass whatever it does.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(null))));
  await expect(chapterText(page)).not.toBeFocused();
  await page.getByRole("button", { name: "Im Text zeigen", exact: true }).click();
  await expect(chapterText(page)).toBeFocused();
  // Before the blank: typed against the word, "nun " would pass through "neben", which rightly
  // drops the finding (F-N35s1-6).
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.type(" nun");
  await expect(chapterText(page)).toHaveText(body.replace("und eben", "und nun eben"));
  await expect(marks(page)).toHaveText(["eben", "wurde geöfnet", "eben"]);
  await expect(
    page.getByText("Text oder Regeln haben sich seit der Prüfung geändert."),
  ).toBeVisible();

  // From the text to the list.
  await marks(page).nth(1).click();
  await expect(page.getByText("Ein Satz im Passiv.")).toBeVisible();
});

test("marks of grammar and style never stand in the text together", async ({ page }) => {
  await world(page);
  await openStyle(page);
  await page.getByRole("button", { name: "Stil prüfen", exact: true }).click();
  await expect(marks(page)).toHaveCount(3);
  await page.getByRole("tab", { name: "Grammatik", exact: true }).click();
  await expect(marks(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Text prüfen", exact: true }).click();
  await expect(marks(page)).toHaveText(["geöfnet"]);
  await expect(chapterText(page).locator(".is-style")).toHaveCount(0);
  await marks(page).click();
  await expect(page.getByText("Möglicher Tippfehler")).toBeVisible();
  await page.getByRole("tab", { name: "Stil", exact: true }).click();
  await expect(chapterText(page).locator(".is-style")).toHaveCount(3);
  await expect(marks(page)).toHaveCount(3);
});

test("rules and thresholds stay stored with the world and reach LanguageTool", async ({
  page,
  tool,
}) => {
  await world(page);
  await openStyle(page);
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      (response.request().postData() ?? "").includes('"longSentence":25') &&
      response.ok(),
  );
  await page.getByText("Regeln", { exact: true }).click();
  await page.getByRole("checkbox", { name: "Passiv", exact: true }).uncheck();
  await page.getByLabel("Höchstens so viele Wörter je Satz").fill("25");
  await saved;
  await page.reload();
  await expect(chapterText(page)).toHaveText(body);
  await openStyle(page);
  await page.getByText("Regeln", { exact: true }).click();
  await expect(page.getByRole("checkbox", { name: "Passiv", exact: true })).not.toBeChecked();
  await expect(page.getByLabel("Höchstens so viele Wörter je Satz")).toHaveValue("25");
  await page.getByRole("button", { name: "Stil prüfen", exact: true }).click();
  await expect(marks(page)).toHaveText(["eben", "eben"]);
  const { alone, asked } = lastRun(tool);
  expect(alone?.ruleValues).toBe("TOO_LONG_SENTENCE_DE:25");
  expect(asked?.ruleValues).toBe("FILLER_WORDS_DE:0");
  expect(asked?.enabledRules).toBe("FILLER_WORDS_DE");
});

test("a rule group switched off stays off, also after a reload", async ({ page, tool }) => {
  await world(page);
  await page.getByRole("radio", { name: "Schreibhilfe", exact: true }).click();
  await page.getByRole("tab", { name: "Grammatik", exact: true }).click();
  await page.getByRole("button", { name: "Text prüfen", exact: true }).click();
  await expect(marks(page)).toHaveText(["geöfnet"]);
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      (response.request().postData() ?? "").includes('"grammarGroupsOff":["spelling"]') &&
      response.ok(),
  );
  await page.getByText("Regeln", { exact: true }).click();
  await page.getByRole("checkbox", { name: "Rechtschreibung", exact: true }).uncheck();
  // It counts from the next run.
  await expect(marks(page)).toHaveText(["geöfnet"]);
  await page.getByRole("button", { name: "Text prüfen", exact: true }).click();
  await expect(page.getByText("Keine offenen Grammatikhinweise.")).toBeVisible();
  await expect(marks(page)).toHaveCount(0);
  expect(tool.checks.at(-1)?.disabledCategories?.split(",")).toContain("TYPOS");
  await saved;

  await page.reload();
  await expect(chapterText(page)).toHaveText(body);
  await page.getByRole("radio", { name: "Schreibhilfe", exact: true }).click();
  await page.getByRole("tab", { name: "Grammatik", exact: true }).click();
  await page.getByText("Regeln", { exact: true }).click();
  await expect(
    page.getByRole("checkbox", { name: "Rechtschreibung", exact: true }),
  ).not.toBeChecked();
  await page.getByRole("checkbox", { name: "Rechtschreibung", exact: true }).check();
  await page.getByRole("button", { name: "Text prüfen", exact: true }).click();
  await expect(marks(page)).toHaveText(["geöfnet"]);
});

test("own words are found as they are written, ignored ones are left out, and both are kept", async ({
  page,
  tool,
}) => {
  await world(page);
  await openStyle(page);
  const runs = tool.checks.length;
  await page.getByText("Wortlisten", { exact: true }).click();
  await page.getByRole("textbox", { name: "Diese Wörter melden", exact: true }).fill("tor");
  await page.getByRole("button", { name: "Wort zum Melden hinzufügen" }).click();
  await expect(marks(page)).toHaveText(["Tor"]);
  await expect(page.getByRole("button", { name: /^Eigene Wörter\s*1$/ })).toBeVisible();
  expect(tool.checks).toHaveLength(runs);

  await page.getByRole("button", { name: "Stil prüfen", exact: true }).click();
  await expect(marks(page)).toHaveText(["eben", "Tor", "wurde geöfnet", "eben"]);
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      (response.request().postData() ?? "").includes('"styleIgnoredWords":["eben"]') &&
      (response.request().postData() ?? "").includes('"styleWords":["tor"]') &&
      response.ok(),
  );
  await page.getByRole("button", { name: "eben", exact: true }).first().click();
  await page.getByRole("button", { name: "„eben“ ignorieren" }).click();
  await expect(marks(page)).toHaveText(["Tor", "wurde geöfnet"]);
  await saved;

  await page.reload();
  await expect(chapterText(page)).toHaveText(body);
  await openStyle(page);
  await expect(marks(page)).toHaveText(["Tor"]);
  await page.getByRole("button", { name: "Stil prüfen", exact: true }).click();
  await expect(marks(page)).toHaveText(["Tor", "wurde geöfnet"]);
});

test("own words are found where no LanguageTool answers", async ({ page }) => {
  await page.route("**/api/writing-assistance/status*", (route) => route.abort());
  await world(page);
  await openStyle(page);
  await expect(
    page.getByText("Der Zustand der Schreibhilfe konnte nicht geladen werden."),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Stil prüfen", exact: true })).toBeDisabled();
  await page.getByText("Wortlisten", { exact: true }).click();
  await page.getByRole("textbox", { name: "Diese Wörter melden", exact: true }).fill("eben");
  await page.getByRole("button", { name: "Wort zum Melden hinzufügen" }).click();
  await expect(marks(page)).toHaveText(["eben", "eben"]);
});

test("on a phone a marked sentence can be revised", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await world(page);
  await page.getByRole("button", { name: "Details", exact: true }).click();
  await openStyle(page);
  await page.getByRole("button", { name: "Stil prüfen", exact: true }).click();
  await page.getByRole("button", { name: "wurde geöfnet", exact: true }).click();
  await expect(page.getByText("Ein Satz im Passiv.")).toBeVisible();
  await page.getByRole("button", { name: "Im Text zeigen", exact: true }).click();
  const styleTab = page.getByRole("tab", { name: "Stil", exact: true });
  await expect(styleTab).toBeHidden();
  const passive = marks(page).filter({ hasText: "wurde geöfnet" });
  await expect(passive).toBeInViewport();
  // A tap into the marked place puts the caret there and leaves the text free.
  await passive.click();
  await expect(chapterText(page)).toBeFocused();
  await passive.click();
  await expect(styleTab).toBeHidden();
});

// One paragraph of each step, and one too short to say anything about.
const steps = [
  "Der alte Hund läuft heute sehr langsam durch den Wald.",
  "Am Abend wartete die Fährfrau wieder am Ufer, obwohl niemand mehr über den dunklen Fluss hinüberfahren wollte.",
  "Die Verwaltungsangestellten überprüfen regelmäßig sämtliche Genehmigungsunterlagen hinsichtlich ihrer Vollständigkeit und Ordnungsmäßigkeit.",
  "Sie ging.",
].join("\n");

const barred = (page: Page) => chapterText(page).locator(".has-readability");

/** The bars as the page paints them, and the lines of the legend. */
const looks = (page: Page) =>
  page.evaluate(() => {
    const form = (element: Element, pseudo?: string) => {
      const look = getComputedStyle(element, pseudo);
      return [
        look.borderInlineStartStyle,
        look.borderInlineStartWidth,
        look.borderInlineStartColor,
      ];
    };
    const bars = [...document.querySelectorAll(".has-readability")].map((line) => {
      line.scrollIntoView({ block: "center" });
      const box = line.getBoundingClientRect();
      const at = Number.parseFloat(getComputedStyle(line, "::before").insetInlineStart);
      const hit = document.elementFromPoint(box.left + at + 1, box.top + box.height / 2);
      return {
        said: line.getAttribute("aria-description"),
        form: form(line, "::before"),
        // The page shows the bar itself: beside its text nothing else belongs to the line. A bar
        // that an ancestor clips away has a place too, but nothing is hit there.
        seen: at < 0 && hit === line,
      };
    });
    const legend = [...document.querySelectorAll(".style-readability .readability-form")];
    return { bars, legend: legend.map((line) => form(line)) };
  });

for (const colorScheme of ["light", "dark"] as const)
  for (const forcedColors of ["none", "active"] as const)
    test(`the readability bars are seen on every size, ${colorScheme}, forced colours ${forcedColors}`, async ({
      page,
    }, testInfo) => {
      await page.emulateMedia({ colorScheme, forcedColors });
      await page.setViewportSize({ width: 1440, height: 900 });
      await world(page, steps);
      await expect(barred(page)).toHaveCount(0);
      await openStyle(page);
      for (const width of [1440, 900, 390, 320]) {
        await page.setViewportSize({ width, height: width < 720 ? 844 : 900 });
        // Of two open panels the middle size keeps one, the chapters.
        if (width === 900) await page.getByRole("button", { name: "Details", exact: true }).click();
        // The sheet of a small screen lies over the text; closed, "Stil" is still what was chosen.
        if (width === 390) await page.keyboard.press("Escape");
        await expect(barred(page)).toHaveCount(3);
        await expect(async () => {
          const { bars, legend } = await looks(page);
          expect(
            bars.map(({ said, seen }) => [said, seen]),
            `${width} px`,
          ).toEqual([
            ["Lesbarkeit: leicht zu lesen", true],
            ["Lesbarkeit: mittelschwer zu lesen", true],
            ["Lesbarkeit: schwer zu lesen", true],
          ]);
          const forms = bars.map(({ form }) => form);
          expect(forms.map(([style]) => style)).toEqual(["solid", "dotted", "double"]);
          expect(forms.map(([, , colour]) => colour)).not.toContain("rgba(0, 0, 0, 0)");
          // Dots fit into the height of the legend; a dash filled it and looked solid.
          if (width >= 900) expect(legend).toEqual(forms);
        }).toPass({ timeout: 5_000 });
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
        ).toBeLessThanOrEqual(0);
        await testInfo.attach(`bars-${colorScheme}-${forcedColors}-${width}`, {
          body: await page.screenshot(),
          contentType: "image/png",
        });
      }
    });

test("the keys cross a paragraph's border with the readability bars as without them", async ({
  page,
}) => {
  await world(page, steps);
  const lines = chapterText(page).locator(".cm-line");
  /** Presses `key` at the first border, types a letter to show where the caret is, and undoes it. */
  const typed = async (place: "before" | "after", key: string) => {
    await lines.first().click();
    await page.keyboard.press(lineEndKey);
    if (place === "after")
      for (const step of ["ArrowDown", lineStartKey]) await page.keyboard.press(step);
    await page.keyboard.press(key);
    await page.keyboard.type("x");
    const text = await lines.allTextContents();
    await expect(async () => {
      await page.keyboard.press("ControlOrMeta+z");
      expect(await lines.allTextContents()).toEqual(steps.split("\n"));
    }).toPass({ timeout: 5_000 });
    return text;
  };
  const all = async () => [
    await typed("after", "Backspace"),
    await typed("before", "Delete"),
    await typed("after", "ArrowLeft"),
    await typed("before", "ArrowRight"),
  ];
  const [first, second, ...rest] = steps.split("\n");
  const joined = [`${first}x${second}`, ...rest];
  const expected = [joined, joined, [`${first}x`, second, ...rest], [first, `x${second}`, ...rest]];
  expect(await all()).toEqual(expected);
  await openStyle(page);
  await expect(chapterText(page).locator(".has-readability")).toHaveCount(3);
  expect(await all()).toEqual(expected);
});

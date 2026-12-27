import type { Page } from "@playwright/test";
import { type LanguageToolStub, startLanguageToolStub } from "./support/languagetool-stub";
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
const marks = (page: Page) => chapterText(page).locator(".writing-issue");

async function openStyle(page: Page) {
  await page.getByRole("radio", { name: "Schreibhilfe", exact: true }).click();
  await page.getByRole("tab", { name: "Stil", exact: true }).click();
}

async function world(page: Page) {
  await seedManuscriptWorld(page, `Stil ${crypto.randomUUID()}`, {
    chapters: [{ id: "c1", title: "Ankunft", note: "", body }],
  });
  await expect(chapterText(page)).toHaveText(body);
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
  const asked = tool.checks.at(-1);
  expect(asked?.enabledOnly).toBe("true");
  // The rules this LanguageTool does not know are left out.
  expect(asked?.enabledRules?.split(",").sort()).toEqual([
    "FILLER_WORDS_DE",
    "PASSIVE_SENTENCE_DE",
    "TOO_LONG_SENTENCE_DE",
  ]);

  // From the list to the text: the caret stands before the finding.
  await page.getByRole("button", { name: "eben", exact: true }).nth(1).click();
  await expect(page.getByText("Ein Füllwort.")).toBeVisible();
  await expect(chapterText(page)).toBeFocused();
  await page.keyboard.type("nun ");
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
  expect(tool.checks.at(-1)?.ruleValues).toBe("TOO_LONG_SENTENCE_DE:25");
  expect(tool.checks.at(-1)?.enabledRules).not.toContain("PASSIVE");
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

test("on a phone the way to a finding uncovers the text", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await world(page);
  await page.getByRole("button", { name: "Details", exact: true }).click();
  await openStyle(page);
  await page.getByRole("button", { name: "Stil prüfen", exact: true }).click();
  await page.getByRole("button", { name: "wurde geöfnet", exact: true }).click();
  await expect(page.getByRole("tab", { name: "Stil", exact: true })).toBeHidden();
  await expect(marks(page).filter({ hasText: "wurde geöfnet" })).toBeInViewport();
});

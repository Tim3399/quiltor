import type { Page, Route } from "@playwright/test";
import { createTestWorld, expect, test } from "./support/world-fixture";

/*
 * T-685: Quiltor opened by plain http under a name that is not localhost. The browser then has
 * no navigator.clipboard and no WebGPU. The page lives at ORIGIN; every request is answered by
 * the suite's own server, so no second server and no name resolution are needed.
 * Runs in Chromium; with QUILTOR_E2E_WEBKIT=1 and an installed WebKit in that engine too.
 */
const ORIGIN = "http://quiltor.test";
const SENTENCE = "Der Morgen lag still über dem Hafen.";

test.use({ contextOptions: { reducedMotion: "reduce" } });

let server = "";

function forward(route: Route) {
  const request = route.request();
  const headers: Record<string, string> = { ...request.headers(), host: new URL(server).host };
  if (headers.origin) headers.origin = server;
  if (headers.referer) headers.referer = headers.referer.replace(ORIGIN, server);
  return route.fetch({ url: request.url().replace(ORIGIN, server), headers });
}

test.beforeEach(async ({ page, baseURL }) => {
  server = new URL(baseURL ?? "http://127.0.0.1:8010").origin;
  await page.route(`${ORIGIN}/**`, async (route) =>
    route.fulfill({ response: await forward(route) }),
  );
});

async function openWorld(page: Page) {
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, "Kopieren ohne https");
  await page.goto(`${ORIGIN}/?world=${world.id}`);
  await page.getByRole("toolbar", { name: "Manuskript" }).waitFor();
  // Without this the spec would pass for the wrong reason.
  expect(await page.evaluate(() => [isSecureContext, typeof navigator.clipboard])).toEqual([
    false,
    "undefined",
  ]);
  const editor = page.getByLabel("Kapiteltext");
  await editor.fill(SENTENCE);
  return editor;
}

/** What the clipboard holds, read by pasting it into a field of its own. */
async function pasted(page: Page) {
  await page.evaluate(() => {
    const field = document.createElement("textarea");
    field.id = "e2e-paste";
    document.body.append(field);
    field.focus();
  });
  await page.keyboard.press("ControlOrMeta+v");
  const field = page.locator("#e2e-paste");
  const value = await field.inputValue();
  await field.evaluate((element) => element.remove());
  return value;
}

const selectionInEditor = (page: Page) =>
  page.evaluate(() => {
    const selection = document.getSelection();
    const anchor = selection?.anchorNode;
    const element = anchor instanceof Element ? anchor : anchor?.parentElement;
    if (!selection || !element?.closest(".cm-content")) return null;
    const { anchorOffset, focusOffset } = selection;
    return { text: String(selection), anchorOffset, focusOffset };
  });

test("the backup dialog copies the path and keeps focus and caret", async ({ page }) => {
  const editor = await openWorld(page);
  await editor.press("Shift+Home");
  await page.getByRole("button", { name: "Mehr", exact: true }).click();
  await page.getByRole("menuitem", { name: "Versionen & Sicherungen", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Versionen & Sicherungen", exact: true });
  await dialog.getByRole("tab", { name: "Automatische Sicherungen", exact: true }).click();
  // The path and its button stand in a section that is closed at first. Opened by keyboard: a
  // click would drop the selection this test is about.
  const storage = dialog.locator("summary", { hasText: "Speicherort der Sicherungen" });
  await storage.focus();
  await page.keyboard.press("Enter");
  const button = dialog.getByRole("button", { name: "Pfad kopieren" });
  await button.focus();
  const before = await selectionInEditor(page);
  expect(before, "the selection has to stand in the chapter editor").not.toBeNull();
  // Shift+Home from the end selects backwards, and backwards it has to stay.
  expect(before?.anchorOffset).toBeGreaterThan(before?.focusOffset ?? 0);

  await page.keyboard.press("Enter");

  const copied = dialog.getByRole("button", { name: "Pfad kopiert" });
  await expect(copied).toBeFocused();
  expect(await selectionInEditor(page)).toEqual(before);
  const path = await pasted(page);
  expect(path).not.toBe("");
  await expect(dialog.locator("code").filter({ hasText: path }).first()).toBeVisible();
});

test("the lookup panel copies a word with its line breaks", async ({ page }) => {
  const word = "\nHaus und Hof\n";
  await page.route("**/api/writing-assistance/status", (route) =>
    route.fulfill({
      json: { ok: true, installed: true, stale: false, version: "test", installed_sources: [] },
    }),
  );
  await page.route("**/api/writing-assistance/lookup", (route) =>
    route.fulfill({
      json: {
        ok: true,
        query: SENTENCE,
        language: "de-DE",
        mode: "dictionary",
        version: "test",
        results: [
          {
            lemma: "Haus",
            partOfSpeech: "noun",
            meaning: "Gebäude",
            values: [word],
            source: "wiktionary",
          },
        ],
      },
    }),
  );
  const editor = await openWorld(page);
  await editor.selectText();
  await page.locator(".held-selection").click({ button: "right" });
  await page
    .getByRole("menu", { name: "Aktionen für die Textauswahl" })
    .getByRole("menuitem", { name: "Nachschlagen" })
    .click();
  await page.getByRole("textbox", { name: "Suchbegriff" }).press("Enter");
  const button = page.getByRole("button", { name: "„Haus“ kopieren" });
  await button.focus();

  await page.keyboard.press("Enter");

  await expect(button).toBeFocused();
  await expect(page.getByText("Kopieren war nicht möglich.")).toBeHidden();
  expect(await pasted(page)).toBe(word);
});

test("the browser AI names https", async ({ page }) => {
  await page.route("**/api/capabilities", async (route) => {
    const response = await forward(route);
    const body = await response.json();
    await route.fulfill({
      response,
      json: {
        ...body,
        instance: { ...body.instance, assistantInstall: false, clientAi: true, testHooks: false },
        user: { ...body.user, serverAi: false },
      },
    });
  });
  await page.route("**/api/assistant/status*", (route) =>
    route.fulfill({
      json: { ok: true, available: true, mode: "local", reason: "", chunks: 0, premium: false },
    }),
  );
  await openWorld(page);
  await page.getByRole("button", { name: "Lokalen Assistenten öffnen" }).click();

  await expect(
    page.getByRole("complementary", { name: "Lokaler Assistent" }).getByText(/über https auf/),
  ).toBeVisible();
});

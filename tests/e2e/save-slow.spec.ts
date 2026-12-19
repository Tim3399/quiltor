// D-F-R2-5: a manuscript save whose answer does not come. After 15 s the author is told, after
// 60 s the client gives the save up and asks the server, once, whether its text arrived. Nothing
// is sent again on its own. The clock is Playwright's; the server is the real one.
import type { Page } from "@playwright/test";
import {
  editor,
  hang,
  openEditor,
  reconnect,
  retryButton,
  stored,
  type,
} from "./support/lost-answers";
import { expect, test } from "./support/world-fixture";

const SLOW = "Quiltor antwortet gerade langsam. Dein Text liegt als Entwurf in diesem Browser.";
const notice = (page: Page) => page.locator(".app-notice");
const status = (page: Page) => page.locator(".app-bar .app-save-status");

/** The manuscript saves the page sends, answered or not. */
function countPuts(page: Page): () => number {
  let puts = 0;
  page.on("request", (request) => {
    if (request.method() === "PUT" && request.url().includes("/api/manuscript?")) puts += 1;
  });
  return () => puts;
}

test("A save that never reaches the server: hint at 15 s, not saved at 60 s, sent again only on request", async ({
  page,
}) => {
  await page.clock.install();
  const world = await openEditor(page);
  const puts = countPuts(page);
  await hang(page);
  await type(page, " A");
  await expect(status(page)).toContainText("Speichert …");
  await page.clock.fastForward(13_000);
  await expect(notice(page)).toHaveCount(0);
  await page.clock.fastForward(3_000);
  await expect(notice(page)).toContainText(SLOW);
  await expect(status(page)).toContainText("Speichert …");

  await page.clock.fastForward(45_000);
  await expect(retryButton(page)).toBeVisible();
  await expect(status(page)).toContainText("Nicht gespeichert");
  await expect(notice(page)).toContainText(SLOW);
  await page.clock.fastForward("10:00");
  expect(puts()).toBe(1);

  await reconnect(page);
  await retryButton(page).click();
  await expect(status(page)).toContainText("Gespeichert");
  expect(puts()).toBe(2);
  expect(await stored(page, world.id)).toBe("Eins A");
  await expect(editor(page)).toHaveText("Eins A");
});

test("A save that reached the server but whose answer hangs: the question finds it, Gespeichert", async ({
  page,
}) => {
  await page.clock.install();
  const world = await openEditor(page);
  const puts = countPuts(page);
  // The server stores the save; its answer never reaches the page.
  await page.route(/\/api\/manuscript\?/, async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    await route.fetch();
  });
  await type(page, " B");
  await expect.poll(() => stored(page, world.id)).toBe("Eins B");
  await page.clock.fastForward(61_000);
  await expect(status(page)).toContainText("Gespeichert");
  await expect(retryButton(page)).toHaveCount(0);
  await expect(notice(page)).toHaveCount(0);
  expect(puts()).toBe(1);
});

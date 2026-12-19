// D-F-R2-5: a manuscript save whose answer does not come. After 15 s the author is told, after
// 60 s the client gives the save up and asks the server, once, whether its text arrived. Nothing
// is sent again on its own. The clock is Playwright's; the server is the real one.
import type { Page, Route } from "@playwright/test";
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

// F-R2-5-1, reproduced only: the question recognises the text, not the save. Two unanswered
// saves of the same text, the first stored between the two questions, the second after its own:
// the page takes the first for the second, and the next save meets the second as a conflict.
// Whether it is fixed now or with a server change (the GET naming the last save) is open with
// the Orchestrator; `test.fail` keeps it in view and turns red once it is fixed.
test("Two unanswered saves of the same text: the next save is no conflict (F-R2-5-1)", async ({
  page,
}) => {
  // QUILTOR_SHOW_F_R2_5_1=1 runs it without the annotation, to see where it fails.
  test.fail(
    process.env.QUILTOR_SHOW_F_R2_5_1 !== "1",
    "F-R2-5-1: the question takes an earlier save of the same text for its own",
  );
  await page.clock.install();
  const world = await openEditor(page);
  const held: Array<Route> = [];
  await page.route(/\/api\/manuscript\?/, async (route) => {
    if (route.request().method() !== "PUT" || held.length >= 2) return route.fallback();
    held.push(route);
  });
  await type(page, " C");
  await expect.poll(() => held.length).toBe(1);
  await page.clock.fastForward(61_000);
  await expect(retryButton(page)).toBeVisible();
  // The first save reaches the server now; its answer is lost.
  await held[0].fetch();
  await retryButton(page).click();
  await expect.poll(() => held.length).toBe(2);
  await page.clock.fastForward(61_000);
  await expect(status(page)).toContainText("Gespeichert");
  // The second one reaches the server after its question.
  await held[1].fetch();
  await type(page, " D");
  await page.clock.fastForward(2_000);
  await expect(page.getByRole("heading", { name: "Konflikt vergleichen" })).toHaveCount(0);
  await expect(status(page)).toContainText("Gespeichert");
  await expect.poll(() => stored(page, world.id)).toBe("Eins C D");
});

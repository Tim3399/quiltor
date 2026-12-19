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

// F-R2-5-1: the question recognises the text, not the save. Two unanswered saves of the same
// text, the first stored between the two questions, the second after its own: the server's
// receipt keeps the version the first expected, so the page must stay on it after "Gespeichert".
test("Two unanswered saves of the same text: the next saves are no conflict (F-R2-5-1)", async ({
  page,
}) => {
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
  await expect(notice(page)).toHaveCount(0);
  // The second one reaches the server after its question.
  await held[1].fetch();
  for (const [typed, text] of [
    [" D", "Eins C D"],
    [" E", "Eins C D E"],
    [" F", "Eins C D E F"],
  ]) {
    await type(page, typed);
    await page.clock.fastForward(2_000);
    await expect.poll(() => stored(page, world.id)).toBe(text);
    await expect(status(page)).toContainText("Gespeichert");
  }
  await expect(page.getByRole("heading", { name: "Konflikt vergleichen" })).toHaveCount(0);
  // Nothing is left over as a draft: a reload offers none and shows what is stored.
  await page.reload();
  await expect(editor(page)).toHaveText("Eins C D E F");
  await expect(page.getByRole("button", { name: "Entwurf retten", exact: true })).toHaveCount(0);
});

// The side of F-R2-5-1's fix: the same text stored by another writer (another tab) counts as
// saved, but the page does not go on from that writer's version without asking. The next save
// meets it as a conflict, shown, not swallowed.
test("The same text stored by another writer: Gespeichert, and the next save is a shown conflict", async ({
  page,
}) => {
  await page.clock.install();
  const world = await openEditor(page);
  let held: Route | undefined;
  await page.route(/\/api\/manuscript\?/, async (route) => {
    if (route.request().method() !== "PUT" || held) return route.fallback();
    held = route;
  });
  await type(page, " G");
  await expect.poll(() => held !== undefined).toBe(true);
  // Another tab stores the very same text, without this page's save mark.
  const sent = held?.request().headers() ?? {};
  const headers = {
    Accept: sent.accept,
    "If-Match": sent["if-match"],
    "Content-Type": "application/json",
  };
  const other = await page.request.put(`/api/manuscript?world=${world.id}`, {
    headers,
    data: held?.request().postData() ?? "",
  });
  expect(other.ok(), await other.text()).toBeTruthy();
  await page.clock.fastForward(61_000);
  await expect(status(page)).toContainText("Gespeichert");
  await type(page, " H");
  await page.clock.fastForward(2_000);
  await expect(status(page)).toContainText("Die gespeicherte Fassung hat sich geändert");
  expect(await stored(page, world.id)).toBe("Eins G");
});

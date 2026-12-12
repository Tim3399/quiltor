// T-428: saves that reach the server while their answers are lost.
import type { Page } from "@playwright/test";
import { seedManuscriptWorld } from "./seed";
import { expect } from "./world-fixture";

export const chapters = (body: string) => ({
  chapters: [{ id: "opening", title: "Anfang", body, note: "" }],
});
export const editor = (page: Page) => page.getByRole("textbox", { name: "Kapiteltext" });
export const retryButton = (page: Page) =>
  page.locator(".app-bar").getByRole("button", { name: "Erneut versuchen", exact: true });

export async function openEditor(page: Page) {
  const world = await seedManuscriptWorld(page, `Antwort ${crypto.randomUUID()}`, chapters("Eins"));
  await expect(editor(page)).toHaveText("Eins");
  return world;
}

/** Let every PUT to `path` reach the server, but drop the answers of the first `count`. */
export async function loseAnswers(
  page: Page,
  count: number,
  path = "/api/manuscript",
): Promise<number[]> {
  const statuses: number[] = [];
  let left = count;
  await page.route(`**${path}?*`, async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    const response = await route.fetch();
    statuses.push(response.status());
    if (left > 0) {
      left -= 1;
      return route.abort("connectionreset");
    }
    return route.fulfill({ response });
  });
  return statuses;
}

type Connection = "open" | "cut" | "hanging";
/** Per page, so that neither a second page nor the next test of the worker inherits it. */
const connections = new WeakMap<Page, { state: Connection }>();

async function setConnection(page: Page, state: Connection): Promise<void> {
  const known = connections.get(page);
  if (known) {
    known.state = state;
    return;
  }
  const connection = { state };
  connections.set(page, connection);
  // A pattern of its own: `page.unroute("**/api/manuscript?*")` takes a test's route away, not this.
  await page.route(/\/api\/manuscript\?/, (route) => {
    if (route.request().method() !== "PUT" || connection.state === "open") return route.fallback();
    return connection.state === "cut" ? route.abort("connectionreset") : undefined;
  });
}

/** Manuscript saves fail as without a connection, until `reconnect`. */
export const cutOff = (page: Page) => setConnection(page, "cut");
/** Manuscript saves stay unanswered, until `reconnect`. */
export const hang = (page: Page) => setConnection(page, "hanging");
/**
 * Lets saves through again and leaves the route in place. Taking a page's last route away turns
 * Playwright's interception off; the requests a page sends at that moment, such as the first ones
 * after a reload, are then never answered (T-499).
 */
export const reconnect = (page: Page) => setConnection(page, "open");

export async function type(page: Page, text: string) {
  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(text);
}

export async function stored(page: Page, id: string): Promise<string> {
  const answer = await page.request.get(`/api/manuscript?world=${id}`);
  return (await answer.json()).payload.chapters[0].body;
}

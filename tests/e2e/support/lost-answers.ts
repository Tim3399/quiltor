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

export async function type(page: Page, text: string) {
  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(text);
}

export async function stored(page: Page, id: string): Promise<string> {
  const answer = await page.request.get(`/api/manuscript?world=${id}`);
  return (await answer.json()).payload.chapters[0].body;
}

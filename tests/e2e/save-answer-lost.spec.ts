// T-428: the answer to a save is lost, while the save itself reached the server. The author's
// own stored version is no conflict; somebody else's still is. Every PUT here goes to the real
// server, only its answer is dropped in the browser.
import type { Page } from "@playwright/test";
import { encodeManuscriptV1 } from "../../packages/client/src/platform/contracts/v1/manuscript";
import { seedExampleWorld } from "./support/example-world";
import { putVersioned, seedManuscriptWorld } from "./support/seed";
import { createTestWorld, expect, registerTestWorld, test } from "./support/world-fixture";

const chapters = (body: string) => ({
  chapters: [{ id: "opening", title: "Anfang", body, note: "" }],
});
const editor = (page: Page) => page.getByRole("textbox", { name: "Kapiteltext" });
const retryButton = (page: Page) =>
  page.locator(".app-bar").getByRole("button", { name: "Erneut versuchen", exact: true });

async function open(page: Page) {
  const world = await seedManuscriptWorld(page, `Antwort ${crypto.randomUUID()}`, chapters("Eins"));
  await expect(editor(page)).toHaveText("Eins");
  return world;
}

/** Let every PUT to `path` reach the server, but drop the answers of the first `count`. */
async function loseAnswers(page: Page, count: number, path = "/api/manuscript"): Promise<number[]> {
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

async function type(page: Page, text: string) {
  await editor(page).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(text);
}

async function stored(page: Page, id: string): Promise<string> {
  const answer = await page.request.get(`/api/manuscript?world=${id}`);
  return (await answer.json()).payload.chapters[0].body;
}

test("Answer lost, then retry: no conflict", async ({ page }) => {
  const world = await open(page);
  const statuses = await loseAnswers(page, 1);
  await type(page, " A");
  await expect(retryButton(page)).toBeVisible();
  await retryButton(page).click();
  await expect.poll(() => statuses).toEqual([200, 200]);
  expect(await stored(page, world.id)).toBe("Eins A");
  await expect(retryButton(page)).toHaveCount(0);
});

test("Answer lost, the author keeps typing: the new text is saved", async ({ page }) => {
  const world = await open(page);
  const statuses = await loseAnswers(page, 1);
  await type(page, " A");
  await expect(retryButton(page)).toBeVisible();
  await type(page, "B");
  await expect.poll(() => statuses).toEqual([200, 200]);
  expect(await stored(page, world.id)).toBe("Eins AB");
});

test("Answer lost twice with typing in between", async ({ page }) => {
  const world = await open(page);
  const statuses = await loseAnswers(page, 2);
  await type(page, " A");
  await expect(retryButton(page)).toBeVisible();
  await type(page, "B");
  await expect.poll(() => statuses).toEqual([200, 200]);
  await expect(retryButton(page)).toBeVisible();
  await retryButton(page).click();
  await expect.poll(() => statuses).toEqual([200, 200, 200]);
  expect(await stored(page, world.id)).toBe("Eins AB");
});

test("A real conflict stays one", async ({ page }) => {
  const world = await open(page);
  const statuses = await loseAnswers(page, 0);
  await putVersioned(page, `/api/manuscript?world=${world.id}`, (revision) =>
    encodeManuscriptV1(chapters("Anderer Tab"), revision),
  );
  await type(page, " A");
  await expect.poll(() => statuses).toEqual([409]);
  await expect(page.getByRole("button", { name: "Entwurf retten", exact: true })).toBeVisible();
  expect(await stored(page, world.id)).toBe("Anderer Tab");
});

test("Two tabs, A's answer lost, B saves, A retries: conflict", async ({ page, context }) => {
  const world = await open(page);
  const statuses = await loseAnswers(page, 1);
  await type(page, " A");
  await expect(retryButton(page)).toBeVisible();

  const second = await context.newPage();
  await second.goto(`/?world=${world.id}`);
  await expect(editor(second)).toHaveText("Eins A");
  const saved = second.waitForResponse(
    (response) =>
      response.url().includes("/api/manuscript?") && response.request().method() === "PUT",
  );
  await type(second, " B");
  expect((await saved).status()).toBe(200);

  await retryButton(page).click();
  await expect.poll(() => statuses).toEqual([200, 409]);
  await page.getByRole("button", { name: "Entwurf retten", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Ungespeicherten Entwurf retten" })).toContainText(
    "Konflikt vergleichen",
  );
  expect(await stored(page, world.id)).toBe("Eins A B");
});

test.describe("the other documents", () => {
  test.beforeEach(({ page }, testInfo) => {
    void page;
    test.skip(
      testInfo.project.name !== "wide",
      "The transport is the same at every width; the wide layout reaches the controls directly.",
    );
  });

  test("Answer lost for the story world, then retry: no conflict", async ({ page }) => {
    const world = await seedExampleWorld(page, { include: ["base", "edge"], open: false });
    await page.goto(`/?world=${world.id}`);
    await page.getByRole("toolbar", { name: "Manuskript" }).waitFor();
    await page.getByRole("button", { name: "Storyboard", exact: true }).click();
    const picker = page.getByRole("combobox", { name: "Storyboard auswählen" });
    await picker.click();
    await page.getByRole("option", { name: world.text("board.x.title") }).click();
    const card = world.text("card.x-ada.label");
    const note = page
      .locator('[data-storyboard-node-kind="reference"]')
      .filter({ hasText: card })
      .getByRole("textbox", { name: `Notiz zu ${card}` });
    const statuses = await loseAnswers(page, 1, "/api/state");
    await note.fill("Kennt das Archiv.");
    await expect(retryButton(page)).toBeVisible();
    await retryButton(page).click();
    await expect.poll(() => statuses).toEqual([200, 200]);
    const answer = await page.request.get(`/api/state?world=${world.id}`);
    expect(await answer.text()).toContain("Kennt das Archiv.");
    await expect(retryButton(page)).toHaveCount(0);
  });

  test("Answer lost for the storyboards, then retry: no conflict", async ({ page }) => {
    const world = await createTestWorld(page, `Antwort ${crypto.randomUUID()}`);
    await page.goto(`/?world=${world.id}`);
    await page.getByRole("toolbar", { name: "Manuskript" }).waitFor();
    await page.getByRole("button", { name: "Storyboard", exact: true }).click();
    const tools = page.getByRole("toolbar", { name: "Storyboard-Werkzeuge" });
    const statuses = await loseAnswers(page, 1, "/api/storyboards");
    await tools.getByRole("button", { name: "Notiz hinzufügen", exact: true }).click();
    await expect(retryButton(page)).toBeVisible();
    await retryButton(page).click();
    await expect.poll(() => statuses).toEqual([200, 200]);
    const answer = await page.request.get(`/api/storyboards?world=${world.id}`);
    expect((await answer.json()).payload.nodes).toHaveLength(1);
    await expect(retryButton(page)).toHaveCount(0);
  });

  test("Answer lost for the save that makes the preview real: the bar goes on retry", async ({
    page,
  }) => {
    await page.addInitScript(() => localStorage.setItem("quiltor-interface-language", "de"));
    await page.goto("/");
    const opened = page.waitForResponse(
      (response) => response.url().endsWith("open-example") && response.ok(),
    );
    await page.getByRole("button", { name: "Hilfe", exact: true }).click();
    await page.getByRole("menuitem", { name: "Beispielwelt öffnen" }).click();
    const id = (await (await opened).json()).world.id as string;
    registerTestWorld(page, id);
    const bar = page.getByRole("status").filter({ hasText: "Beispielwelt – sobald du etwas" });
    await expect(bar).toBeVisible();

    const statuses = await loseAnswers(page, 1);
    await type(page, " Ein neuer Satz.");
    await expect(retryButton(page)).toBeVisible();
    await expect(bar).toBeVisible();
    await retryButton(page).click();
    await expect.poll(() => statuses).toEqual([200, 200]);
    await expect(bar).toHaveCount(0);
    const listed = (await (await page.request.get("/api/worlds")).json()).worlds as {
      id: string;
      title: string;
    }[];
    const title = listed.find((world) => world.id === id)?.title;
    expect(title).toBeTruthy();
    await expect(page.locator(".app-bar")).toContainText(title as string);
  });
});

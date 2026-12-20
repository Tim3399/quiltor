// T-428: more of save-answer-lost.spec.ts, in the wide project only.
import type { Page } from "@playwright/test";
import { encodeManuscriptV1 } from "../../packages/client/src/platform/contracts/v1/manuscript";
import { seedExampleWorld } from "./support/example-world";
import {
  chapters,
  editor,
  loseAnswers,
  openEditor,
  retryButton,
  stored,
  type,
} from "./support/lost-answers";
import { putVersioned } from "./support/seed";
import { createTestWorld, expect, registerTestWorld, test } from "./support/world-fixture";

test("Answer lost twice with typing in between", async ({ page }) => {
  const world = await openEditor(page);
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
  const world = await openEditor(page);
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
  const world = await openEditor(page);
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

test("Two pages on the same state, both name their save: the second gets a conflict", async ({
  page,
  context,
}) => {
  const world = await openEditor(page);
  const second = await context.newPage();
  await second.goto(`/?world=${world.id}`);
  await expect(editor(second)).toHaveText("Eins");
  const put = (tab: Page) =>
    tab.waitForResponse(
      (response) =>
        response.url().includes("/api/manuscript?") && response.request().method() === "PUT",
    );
  const [firstPut, secondPut] = [put(page), put(second)];
  await type(page, " A");
  const first = await firstPut;
  expect(first.status()).toBe(200);
  await type(second, " B");
  const other = await secondPut;
  // The same expected revision and a mark on both: only whose mark it is tells them apart.
  const [a, b] = [first.request().headers(), other.request().headers()];
  expect(b["if-match"]).toBe(a["if-match"]);
  expect(a["quiltor-save"]).toMatch(/^[A-Za-z0-9-]+:\d+$/);
  expect(b["quiltor-save"]).toMatch(/^[A-Za-z0-9-]+:\d+$/);
  expect(b["quiltor-save"]).not.toBe(a["quiltor-save"]);
  expect(other.status()).toBe(409);
  expect(await stored(page, world.id)).toBe("Eins A");
});

test.describe("the other documents", () => {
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

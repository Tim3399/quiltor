// T-528: drafts that will not stay are named on the start page, and an expired draft is offered
// once more when its world opens. Local mode: the drafts belong to the one local person.
import type { Page } from "@playwright/test";
import { createTestWorld, expect, test } from "./support/world-fixture";

const DAY = 86_400_000;
const LIFETIME = 30 * DAY;
// A world id the server has never had: asked about it, it says "not found".
const GONE = "0123456789abcdef0123456789abcdef";
const TITLE = "Hier liegt noch ungespeicherter Text";

/**
 * Puts down a draft as an earlier page did, `age` ms before now, then opens "/" as a new visit.
 * The write happens on a same-origin page without the app: written while the app runs, the draft
 * can land before the app's first look at the worlds, so that very visit already shows and marks
 * it, and the next visit is "the visit after" (D-650, D-699).
 */
async function putDraft(page: Page, worldId: string, title: string, age: number) {
  await page.goto("/api/version");
  await page.evaluate(
    ({ worldId, title, age }) => {
      const value = { chapters: [{ id: "c1", title: "Ankunft", body: "Regen.", note: "" }] };
      localStorage.setItem(
        `quiltor.draft.v2:local:${worldId}:manuscript:earlier-page`,
        JSON.stringify({
          family: "manuscript",
          savedAt: Date.now() - age,
          worldTitle: title,
          value,
        }),
      );
    },
    { worldId, title, age },
  );
  await page.goto("/");
}

const drafts = (page: Page) =>
  page.evaluate(() =>
    Object.keys(localStorage).filter(
      (key) => key.startsWith("quiltor.draft.v2:local:") && !key.includes(":shown:"),
    ),
  );

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("quiltor-interface-language", "de"));
  await page.goto("/");
});

test("names a draft of a gone world and lets it go only in the visit after (D-650)", async ({
  page,
}) => {
  await putDraft(page, GONE, "Der gläserne Atlas", LIFETIME + DAY);
  await expect(page.getByText(TITLE)).toBeVisible();
  await expect(
    page.getByText("Ein Entwurf gehört zu einer Welt, die gerade nicht da ist."),
  ).toBeVisible();
  expect(await drafts(page)).toHaveLength(1);
  await page.getByRole("button", { name: "Entwürfe ansehen" }).click();
  const list = page.getByRole("dialog", { name: "Entwürfe in diesem Browser" });
  await expect(list).toContainText("Der gläserne Atlas");
  await page.keyboard.press("Escape");
  await page.reload();
  await expect.poll(() => drafts(page)).toHaveLength(0);
  await expect(page.getByText(TITLE)).toHaveCount(0);
});

test("keeps a young draft of a gone world, visit after visit", async ({ page }) => {
  await putDraft(page, GONE, "Der gläserne Atlas", DAY);
  await expect(page.getByText(TITLE)).toBeVisible();
  await page.reload();
  await expect(page.getByText(TITLE)).toBeVisible();
  expect(await drafts(page)).toHaveLength(1);
});

test("offers an expired draft once when its world opens: closing it lets it go", async ({
  page,
}) => {
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, "Nebelhafen");
  await putDraft(page, world.id, "Nebelhafen", LIFETIME + DAY);
  await expect(page.getByText("Ein Entwurf zu „Nebelhafen“ ist älter als 30 Tage.")).toBeVisible();
  await page.goto(`/?world=${world.id}`);
  const offer = page.getByRole("heading", { name: "Ungespeicherter Entwurf gefunden: Manuskript" });
  await expect(offer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(offer).toHaveCount(0);
  await expect.poll(() => drafts(page)).toHaveLength(0);
});

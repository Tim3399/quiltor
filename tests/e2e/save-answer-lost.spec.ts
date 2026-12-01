// T-428: the answer to a save is lost, while the save itself reached the server. The author's
// own stored version is no conflict. Every PUT here goes to the real server, only its answer is
// dropped in the browser. These two run at every width; save-answer-lost-cases has the rest.
import { loseAnswers, openEditor, retryButton, stored, type } from "./support/lost-answers";
import { expect, test } from "./support/world-fixture";

test("Answer lost, then retry: no conflict", async ({ page }) => {
  const world = await openEditor(page);
  const statuses = await loseAnswers(page, 1);
  await type(page, " A");
  await expect(retryButton(page)).toBeVisible();
  await retryButton(page).click();
  await expect.poll(() => statuses).toEqual([200, 200]);
  expect(await stored(page, world.id)).toBe("Eins A");
  await expect(retryButton(page)).toHaveCount(0);
});

test("Answer lost, the author keeps typing: the new text is saved", async ({ page }) => {
  const world = await openEditor(page);
  const statuses = await loseAnswers(page, 1);
  await type(page, " A");
  await expect(retryButton(page)).toBeVisible();
  await type(page, "B");
  await expect.poll(() => statuses).toEqual([200, 200]);
  expect(await stored(page, world.id)).toBe("Eins AB");
});

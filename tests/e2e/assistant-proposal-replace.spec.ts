import {
  askAssistant,
  mockAssistantStatus,
  mockCompletedJob,
  openAssistantDrawer,
} from "./support/assistant";
import { seedExampleWorld } from "./support/example-world";
import { expect, test } from "./support/world-fixture";

// Accepting an update keeps a written description unless the author ticks "replace" (T-707).
test("A written description is replaced only on the tick, and one undo brings it back", async ({
  page,
}) => {
  const PROPOSED = "Führt jetzt das Gasthaus.";
  const update = { kind: "update_element", elementId: "ada", patch: { sub: PROPOSED } };
  await mockAssistantStatus(page);
  await mockCompletedJob(page, {
    id: "job-proposal-replace",
    createdAt: "2026-12-27T08:00:00Z",
    result: { message: "Zwei Vorschläge zu Ada.", sources: [], proposals: [update, update] },
  });
  const world = await seedExampleWorld(page);
  const written = world.text("el.ada.sub");
  const stored = async () => {
    const response = await page.request.get(`/api/state?world=${world.id}`);
    const { payload } = (await response.json()) as {
      payload: { nodes: Array<{ id: string; sub: string }> };
    };
    return payload.nodes.find((node) => node.id === "ada")?.sub;
  };

  await expect(page.getByRole("toolbar", { name: "Manuskript" })).toBeVisible();
  const drawer = await openAssistantDrawer(page);
  await askAssistant(drawer, "Ergänze Ada.");
  const cards = drawer.locator(".assistant-proposal");
  await expect(cards.first()).toContainText(written);
  await expect(cards.first()).toContainText(PROPOSED);

  await cards.first().getByRole("button", { name: "Übernehmen" }).click();
  await expect(cards.first()).toHaveClass(/is-applied/);
  expect(await stored()).toBe(written);

  await cards.nth(1).getByRole("checkbox", { name: "Ersetzen: Beschreibung" }).check();
  await cards.nth(1).getByRole("button", { name: "Übernehmen" }).click();
  await expect.poll(stored).toBe(PROPOSED);

  // The drawer lies over the toolbar.
  await drawer.getByRole("button", { name: "Assistent schließen" }).click();
  await expect(drawer).toBeHidden();
  await page.getByRole("toolbar").getByRole("button", { name: "Rückgängig" }).click();
  await expect.poll(stored).toBe(written);
});

import {
  askAssistant,
  mockAssistantStatus,
  mockCompletedJob,
  openAssistantDrawer,
} from "./support/assistant";
import { createTestWorld, expect, test } from "./support/world-fixture";

test("A skipped assistant relationship remains retryable after its elements are accepted", async ({
  page,
}) => {
  await mockAssistantStatus(page);
  await mockCompletedJob(page, {
    id: "job-proposal-retry",
    createdAt: "2026-09-08T12:00:00Z",
    result: {
      message: "Ich habe Ada, Bela und ihre Beziehung als Vorschläge vorbereitet.",
      sources: [],
      proposals: [
        {
          kind: "create_element",
          tempId: "new:ada",
          element: { type: "person", name: "Ada" },
        },
        {
          kind: "create_element",
          tempId: "new:bela",
          element: { type: "person", name: "Bela" },
        },
        {
          kind: "create_relationship",
          relationship: {
            from: "new:ada",
            to: "new:bela",
            label: "Vertrauen",
            directed: false,
          },
        },
      ],
      proposalGroups: [
        { id: "elements", proposalIndexes: [0, 1] },
        { id: "relationships", proposalIndexes: [2] },
      ],
    },
  });

  // world: accepting creates figures the shared world already has.
  const world = await createTestWorld(page, "Vorschläge erneut übernehmen");
  const readStoredWorld = async () => {
    const response = await page.request.get(`/api/state?world=${world.id}`);
    expect(response.ok(), "The real world state can be read from the application server").toBe(
      true,
    );
    const document = (await response.json()) as {
      payload: {
        nodes: Array<{ id: string; name: string }>;
        edges: Array<{ from: string; to: string; label: string }>;
      };
    };
    return document.payload;
  };

  // The world is saved 800 ms after a change and the save can wait on a busy server, so the
  // stored state is read after the save has answered, bounded by the test timeout rather than
  // by the five seconds of a poll.
  const nextSave = () =>
    page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        response.url().includes(`/api/state?world=${world.id}`),
    );

  await page.goto(`/?world=${world.id}`);
  await expect(page.getByRole("toolbar", { name: "Manuskript" })).toBeVisible();
  const drawer = await openAssistantDrawer(page);
  await askAssistant(drawer, "Lege Ada und Bela mit ihrer Beziehung an.");

  const relationships = drawer.locator(".assistant-proposal-group").filter({
    has: page.getByText("Beziehungen", { exact: true }),
  });
  const elements = drawer.locator(".assistant-proposal-group").filter({
    has: page.getByText("Elemente", { exact: true }),
  });
  const missingElements =
    "Übernimm zuerst die benötigten Elemente. Danach kannst du diesen Vorschlag erneut übernehmen.";

  await relationships.getByRole("button", { name: "Gruppe übernehmen", exact: true }).click();
  await expect(relationships.getByRole("status")).toHaveText(missingElements);
  await expect(
    relationships.getByRole("button", { name: "Übernehmen", exact: true }),
  ).toBeEnabled();
  await expect(relationships.getByRole("button", { name: "Übernommen", exact: true })).toHaveCount(
    0,
  );
  expect(await readStoredWorld()).toMatchObject({ nodes: [], edges: [] });

  const elementsSaved = nextSave();
  await elements.getByRole("button", { name: "Gruppe übernehmen", exact: true }).click();
  await expect(elements.getByRole("button", { name: "Übernommen", exact: true })).toHaveCount(2);
  await expect(page.locator(".story-node")).toHaveCount(2);
  await expect(page.locator(".react-flow__edge")).toHaveCount(0);
  expect((await elementsSaved).ok(), "The accepted elements are saved").toBe(true);
  const storedElements = await readStoredWorld();
  expect({
    names: storedElements.nodes.map((node) => node.name).sort(),
    edges: storedElements.edges.length,
  }).toEqual({ names: ["Ada", "Bela"], edges: 0 });

  const relationshipSaved = nextSave();
  await relationships.getByRole("button", { name: "Übernehmen", exact: true }).click();
  await expect(
    relationships.getByRole("button", { name: "Übernommen", exact: true }),
  ).toBeDisabled();
  await expect(relationships.getByRole("status")).toHaveCount(0);
  await expect(drawer.getByRole("button", { name: "Übernommen", exact: true })).toHaveCount(3);
  await expect(page.locator(".story-node")).toHaveCount(2);
  await expect(page.locator(".react-flow__edge")).toHaveCount(1);
  expect((await relationshipSaved).ok(), "The accepted relationship is saved").toBe(true);
  const stored = await readStoredWorld();
  const names = new Map(stored.nodes.map((node) => [node.id, node.name]));
  expect({
    nodes: stored.nodes.length,
    edges: stored.edges.map((edge) => ({
      from: names.get(edge.from),
      to: names.get(edge.to),
      label: edge.label,
    })),
  }).toEqual({ nodes: 2, edges: [{ from: "Ada", to: "Bela", label: "Vertrauen" }] });
});

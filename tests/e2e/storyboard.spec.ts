import type { Locator, Page, Response } from "@playwright/test";
import { WORLD } from "../world/ids.generated";
import { encodeStoryWorldDocument } from "./support/application-api";
import { revisionFromEtag } from "./support/etag";
import { seedExampleWorld } from "./support/example-world";
import { clickVisibleGraphEdge } from "./support/graph-interaction";
import { openToolbarOverflow } from "./support/toolbar-overflow";
import { createTestWorld, expect, test } from "./support/world-fixture";

function waitForSuccessfulStoryboardWrite(page: Page, payloadMarker: string) {
  return page.waitForResponse(
    (response) =>
      response.url().includes("/api/storyboards") &&
      response.request().method() === "PUT" &&
      Boolean(response.request().postData()?.includes(payloadMarker)) &&
      response.ok(),
  );
}

async function openStoryboard(page: Page, worldId: string) {
  await page.goto(`/?world=${worldId}`);
  await page.getByRole("toolbar", { name: "Manuskript" }).waitFor();
  await page.getByRole("button", { name: "Storyboard", exact: true }).click();
  await page.getByRole("toolbar", { name: "Storyboard-Werkzeuge" }).waitFor();
}

async function selectBoard(page: Page, title: string) {
  const boardSelect = page.getByRole("combobox", { name: "Storyboard auswählen" });
  await boardSelect.click();
  await page.getByRole("option", { name: title, exact: true }).click();
  await expect(boardSelect).toContainText(title);
}

async function openStoryboardLibrary(page: Page) {
  const library = page.locator("aside.storyboard-library");
  if (!(await library.isVisible())) {
    await page
      .getByRole("toolbar", { name: "Storyboard-Werkzeuge" })
      .getByRole("button", { name: "Elementbibliothek ein-/ausblenden" })
      .click();
  }
  await expect(library).toBeVisible();
  return library;
}

async function expectInsideViewport(locator: Locator, page: Page) {
  const [bounds, viewport] = await Promise.all([
    locator.boundingBox(),
    page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })),
  ]);
  if (!bounds) throw new Error("Expected element has no browser bounds");
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.y).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width + 1);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(viewport.height + 1);
}

async function dragBy(page: Page, target: ReturnType<Page["locator"]>, x: number, y: number) {
  const bounds = await target.boundingBox();
  if (!bounds) throw new Error("Drag target has no browser bounds");
  const start = {
    x: bounds.x + bounds.width / 2,
    y: bounds.y + bounds.height / 2,
  };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + x, start.y + y, { steps: 8 });
  await page.mouse.up();
}

async function dragBetween(page: Page, source: Locator, target: Locator) {
  const sourceBounds = await source.boundingBox();
  const targetBounds = await target.boundingBox();
  if (!sourceBounds || !targetBounds) throw new Error("Connection handle has no browser bounds");
  await page.mouse.move(
    sourceBounds.x + sourceBounds.width / 2,
    sourceBounds.y + sourceBounds.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    targetBounds.x + targetBounds.width / 2,
    targetBounds.y + targetBounds.height / 2,
    { steps: 12 },
  );
  await page.mouse.up();
}

type StoryboardWireNode = {
  id: string;
  kind: string;
  x: number;
  y: number;
  zIndex?: number;
  target?: { kind?: string; id?: string };
};

type StoryboardWireEdge = {
  id: string;
  sourceNodeId: string;
  targetNodeId: string;
  label?: string;
  directed?: boolean;
};

type StoryboardWireEnvelope = {
  payload: {
    nodes: StoryboardWireNode[];
    edges: StoryboardWireEdge[];
  };
};

function writtenStoryboard(response: Response) {
  return response.request().postDataJSON() as StoryboardWireEnvelope;
}

async function loadedStoryboard(page: Page, worldId: string) {
  const response = await page.request.get(`/api/storyboards?world=${worldId}`);
  expect(response.ok()).toBe(true);
  return (await response.json()) as StoryboardWireEnvelope;
}

async function storyboardViewportZoom(page: Page) {
  return page.locator(".storyboard-flow .react-flow__viewport").evaluate((viewport) => {
    const transform = new DOMMatrixReadOnly(getComputedStyle(viewport).transform);
    return Math.hypot(transform.a, transform.b);
  });
}

test("storyboard boards and notes survive a reload", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "The persistence path is viewport-independent and only needs one run.",
  );

  // world: an empty board: exact note and card counts, geometry of the empty canvas.
  const world = await createTestWorld(page, `Storyboard E2E ${crypto.randomUUID()}`);
  const boardTitle = `Akt Zwei ${crypto.randomUUID()}`;
  const noteText = `Mara findet den Nordhafen ${crypto.randomUUID()}`;

  await openStoryboard(page, world.id);

  const toolbar = page.getByRole("toolbar", { name: "Storyboard-Werkzeuge" });
  await openToolbarOverflow(page, "Storyboard-Werkzeuge", "Storyboard hinzufügen");

  await openToolbarOverflow(page, "Storyboard-Werkzeuge", "Storyboard umbenennen");
  const boardName = toolbar.getByRole("textbox", { name: "Storyboard-Name" });
  await expect(boardName).toHaveValue("Neues Storyboard 2");
  await boardName.fill(boardTitle);
  await boardName.press("Enter");

  const saved = waitForSuccessfulStoryboardWrite(page, noteText);
  await toolbar.getByRole("button", { name: "Notiz hinzufügen", exact: true }).click();

  const note = page.locator('[data-storyboard-node-kind="note"]');
  await expect(note).toHaveCount(1);
  const noteEditor = note.getByRole("textbox", { name: "Storyboard-Notiz" });
  await noteEditor.fill(noteText);

  const saveResponse = await saved;
  expect(saveResponse.status()).toBe(200);
  await expect(page.getByRole("status")).toContainText("Gespeichert");

  await page.reload();
  await page.getByRole("toolbar", { name: "Manuskript" }).waitFor();
  await page.getByRole("button", { name: "Storyboard", exact: true }).click();
  await page.getByRole("toolbar", { name: "Storyboard-Werkzeuge" }).waitFor();

  const boardSelect = page.getByRole("combobox", { name: "Storyboard auswählen" });
  await boardSelect.click();
  await page.getByRole("option", { name: boardTitle, exact: true }).click();

  await expect(boardSelect).toContainText(boardTitle);
  const persistedNote = page.locator('[data-storyboard-node-kind="note"]');
  await expect(persistedNote).toHaveCount(1);
  await expect(persistedNote.getByRole("textbox", { name: "Storyboard-Notiz" })).toHaveText(
    noteText,
  );
});

test("uncritical storyboard cards can be deleted and restored from the keyboard", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "Keyboard deletion, undo, and persistence are viewport-independent and only need one run.",
  );

  // world: an empty board: exact note and card counts, geometry of the empty canvas.
  const world = await createTestWorld(page, `Storyboard Delete Keys ${crypto.randomUUID()}`);
  const editorText = `Schutztext ${crypto.randomUUID()}`;
  await openStoryboard(page, world.id);

  const toolbar = page.getByRole("toolbar", { name: "Storyboard-Werkzeuge" });
  const noteCreatedWithDelete = waitForSuccessfulStoryboardWrite(page, '"kind":"note"');
  await toolbar.getByRole("button", { name: "Notiz hinzufügen", exact: true }).click();
  const deleteCreation = writtenStoryboard(await noteCreatedWithDelete).payload.nodes.filter(
    (node) => node.kind === "note",
  );
  expect(deleteCreation).toHaveLength(1);
  const deleteNoteId = deleteCreation[0].id;
  const deleteNote = page.locator(`.react-flow__node[data-id="${deleteNoteId}"]`);
  await expect(deleteNote).toBeVisible();

  // Toolbar additions share the canvas center. Move the first card so both remain user-clickable.
  const firstNoteMoved = waitForSuccessfulStoryboardWrite(page, `"id":"${deleteNoteId}"`);
  await dragBy(page, deleteNote.locator(".storyboard-node__header"), -320, -120);
  await firstNoteMoved;

  const noteCreatedWithBackspace = waitForSuccessfulStoryboardWrite(page, '"kind":"note"');
  await toolbar.getByRole("button", { name: "Notiz hinzufügen", exact: true }).click();
  const backspaceCreation = writtenStoryboard(await noteCreatedWithBackspace).payload.nodes.filter(
    (node) => node.kind === "note",
  );
  expect(backspaceCreation).toHaveLength(2);
  const backspaceNoteId = backspaceCreation.find((node) => node.id !== deleteNoteId)?.id;
  expect(backspaceNoteId).toBeTruthy();
  if (!backspaceNoteId) throw new Error("Second Storyboard note was not created");

  const backspaceNote = page.locator(`.react-flow__node[data-id="${backspaceNoteId}"]`);
  await expect(backspaceNote).toBeVisible();

  // Editing surfaces own Backspace/Delete. Neither key may bubble into card deletion.
  const editor = deleteNote.getByRole("textbox", { name: "Storyboard-Notiz" });
  const editorSaved = waitForSuccessfulStoryboardWrite(page, editorText);
  await editor.fill(editorText);
  await editorSaved;

  const shortenedEditorText = editorText.slice(0, -1);
  const editorBackspaceSaved = waitForSuccessfulStoryboardWrite(page, shortenedEditorText);
  await editor.press("End");
  await editor.press("Backspace");
  await editorBackspaceSaved;
  await expect(editor).toHaveText(shortenedEditorText);
  await expect(page.locator('[data-storyboard-node-kind="note"]')).toHaveCount(2);

  const search = page.getByRole("searchbox", { name: "Welt durchsuchen" });
  await search.fill("Suche");
  await search.press("Home");
  await search.press("Delete");
  await expect(search).toHaveValue("uche");
  await expect(page.locator('[data-storyboard-node-kind="note"]')).toHaveCount(2);

  await deleteNote.locator(".storyboard-node__header").click();
  await expect(deleteNote.locator(".storyboard-node")).toHaveClass(/is-selected/);
  const deletedWithDelete = waitForSuccessfulStoryboardWrite(page, `"id":"${backspaceNoteId}"`);
  await page.keyboard.press("Delete");
  const deleteResponse = writtenStoryboard(await deletedWithDelete);
  expect(deleteResponse.payload.nodes.some((node) => node.id === deleteNoteId)).toBe(false);
  expect(deleteResponse.payload.nodes.some((node) => node.id === backspaceNoteId)).toBe(true);
  await expect(deleteNote).toHaveCount(0);

  const undoSaved = waitForSuccessfulStoryboardWrite(page, `"id":"${deleteNoteId}"`);
  await toolbar.getByRole("button", { name: "Rückgängig", exact: true }).click();
  const undoResponse = writtenStoryboard(await undoSaved);
  expect(undoResponse.payload.nodes.some((node) => node.id === deleteNoteId)).toBe(true);
  await expect(deleteNote).toBeVisible();

  await backspaceNote.locator(".storyboard-node__header").click();
  await expect(backspaceNote.locator(".storyboard-node")).toHaveClass(/is-selected/);
  const deletedWithBackspace = waitForSuccessfulStoryboardWrite(page, `"id":"${deleteNoteId}"`);
  await page.keyboard.press("Backspace");
  const backspaceResponse = writtenStoryboard(await deletedWithBackspace);
  expect(backspaceResponse.payload.nodes.some((node) => node.id === deleteNoteId)).toBe(true);
  expect(backspaceResponse.payload.nodes.some((node) => node.id === backspaceNoteId)).toBe(false);
  await expect(backspaceNote).toHaveCount(0);
  await expect(page.getByRole("status")).toContainText("Gespeichert");

  let persisted = await loadedStoryboard(page, world.id);
  expect(persisted.payload.nodes.filter((node) => node.kind === "note")).toEqual([
    expect.objectContaining({ id: deleteNoteId }),
  ]);

  await page.reload();
  await page.getByRole("toolbar", { name: "Manuskript" }).waitFor();
  await page.getByRole("button", { name: "Storyboard", exact: true }).click();
  await page.getByRole("toolbar", { name: "Storyboard-Werkzeuge" }).waitFor();
  await expect(
    page.locator(`.react-flow__node[data-id="${deleteNoteId}"] [data-storyboard-node-kind="note"]`),
  ).toHaveCount(1);
  await expect(page.locator(`.react-flow__node[data-id="${backspaceNoteId}"]`)).toHaveCount(0);
  persisted = await loadedStoryboard(page, world.id);
  expect(persisted.payload.nodes.filter((node) => node.kind === "note")).toEqual([
    expect.objectContaining({ id: deleteNoteId }),
  ]);
});

test("no key deletes or undoes on the storyboard behind a modal dialog (T-462)", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "wide", "Keyboard handling is viewport-independent.");

  // world: an empty board: exact note and card counts, geometry of the empty canvas.
  const world = await createTestWorld(page, `Storyboard Behind Dialog ${crypto.randomUUID()}`);
  await openStoryboard(page, world.id);
  const toolbar = page.getByRole("toolbar", { name: "Storyboard-Werkzeuge" });
  const created = waitForSuccessfulStoryboardWrite(page, '"kind":"note"');
  await toolbar.getByRole("button", { name: "Notiz hinzufügen", exact: true }).click();
  const noteId = writtenStoryboard(await created).payload.nodes.find(
    (node) => node.kind === "note",
  )?.id;
  if (!noteId) throw new Error("The Storyboard note was not created");
  const note = page.locator(`.react-flow__node[data-id="${noteId}"]`);
  await note.locator(".storyboard-node__header").click();
  await expect(note.locator(".storyboard-node")).toHaveClass(/is-selected/);

  // The command palette is a modal dialog. Focus falls back to the page when a button in a
  // dialog is disabled; the keys then land on the body, outside the dialog.
  await page.keyboard.press("ControlOrMeta+k");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  // One key at a time: an undo after a delete would hide the delete.
  for (const key of ["Delete", "Backspace", "ControlOrMeta+z"]) {
    await page.keyboard.press(key);
    await page.waitForTimeout(1500);
    await expect(note, `after ${key}`).toBeVisible();
    const stored = await loadedStoryboard(page, world.id);
    expect(
      stored.payload.nodes.map((node) => node.id),
      `after ${key}`,
    ).toContain(noteId);
  }

  // The card was still selected all along: once the dialog is gone, Delete removes it.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  const deleted = page.waitForResponse(
    (response) =>
      response.url().includes("/api/storyboards") &&
      response.request().method() === "PUT" &&
      !response.request().postData()?.includes(noteId) &&
      response.ok(),
  );
  await page.keyboard.press("Delete");
  await deleted;
  await expect(note).toHaveCount(0);
});

test("a world reference can be dragged onto the empty storyboard centre", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "Native drag and drop only needs one run in a stable desktop viewport.",
  );

  // world: an empty board: exact note and card counts, geometry of the empty canvas.
  const world = await createTestWorld(page, `Storyboard Drag E2E ${crypto.randomUUID()}`);
  const referenceNote = `Wendepunkt am Hafen ${crypto.randomUUID()}`;

  await openStoryboard(page, world.id);

  const emptyState = page.getByLabel("Platz für deine Ideen", { exact: true });
  const chapterSource = page.getByRole("button", {
    name: "Ohne Titel auf dem Storyboard platzieren",
    exact: true,
  });
  await expect(emptyState).toBeVisible();
  await expect(chapterSource).toBeVisible();

  const dropped = waitForSuccessfulStoryboardWrite(page, '"kind":"chapter"');
  await chapterSource.dragTo(emptyState);

  const dropResponse = await dropped;
  expect(dropResponse.status()).toBe(200);
  await expect(page.getByRole("status")).toContainText("Gespeichert");

  const referenceCard = page.locator('[data-storyboard-node-kind="reference"]');
  await expect(referenceCard).toHaveCount(1);
  await expect(referenceCard).toContainText("Ohne Titel");

  // The card shows the chapter's one note, so the note is saved with the manuscript (T-177).
  const noteSaved = page.waitForResponse(
    (response) =>
      response.url().includes("/api/manuscript") &&
      response.request().method() === "PUT" &&
      Boolean(response.request().postData()?.includes(referenceNote)) &&
      response.ok(),
  );
  await referenceCard.getByRole("textbox", { name: "Notiz zu Ohne Titel" }).fill(referenceNote);
  const noteResponse = await noteSaved;
  expect(noteResponse.status()).toBe(200);
  await expect(page.getByRole("status")).toContainText("Gespeichert");

  await page.reload();
  await page.getByRole("toolbar", { name: "Manuskript" }).waitFor();
  await page.getByRole("button", { name: "Storyboard", exact: true }).click();
  await page.getByRole("toolbar", { name: "Storyboard-Werkzeuge" }).waitFor();

  const persistedReference = page.locator('[data-storyboard-node-kind="reference"]');
  await expect(persistedReference).toHaveCount(1);
  await expect(persistedReference).toContainText("Ohne Titel");
  await expect(persistedReference.getByRole("textbox", { name: "Notiz zu Ohne Titel" })).toHaveText(
    referenceNote,
  );
});

test("an empty note can be placed freely on the storyboard from the library", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "Native palette dragging only needs one run in a stable desktop viewport.",
  );

  // world: an empty board: exact note and card counts, geometry of the empty canvas.
  const world = await createTestWorld(page, `Storyboard Note Drag E2E ${crypto.randomUUID()}`);
  await openStoryboard(page, world.id);

  const noteSource = page.getByRole("button", {
    name: "Leere Notiz auf dem Storyboard platzieren",
    exact: true,
  });
  const pane = page.locator(".storyboard-flow .react-flow__pane");
  const viewport = page.locator(".storyboard-flow .react-flow__viewport");
  await expect(noteSource).toBeVisible();
  await expect(noteSource).toHaveAttribute("draggable", "true");
  await expect(pane).toBeVisible();
  await expect(page.locator('[data-storyboard-node-kind="note"]')).toHaveCount(0);

  await expect
    .poll(async () =>
      viewport.evaluate((element) => {
        const transform = new DOMMatrixReadOnly(getComputedStyle(element).transform);
        return {
          x: Number(transform.e.toFixed(3)),
          y: Number(transform.f.toFixed(3)),
          zoom: Number(Math.hypot(transform.a, transform.b).toFixed(3)),
        };
      }),
    )
    .toEqual({ x: 0, y: 0, zoom: 1 });

  const paneBounds = await pane.boundingBox();
  if (!paneBounds) throw new Error("Storyboard pane has no browser bounds");
  const targetPosition = {
    x: Math.round(paneBounds.width * 0.68),
    y: Math.round(paneBounds.height * 0.26),
  };
  const freePaneHit = await page.evaluate(
    ({ x, y }) => {
      const target = document.elementFromPoint(x, y);
      return Boolean(
        target?.closest(".react-flow__pane") &&
          !target.closest(
            ".storyboard-empty-state, .storyboard-breadcrumb-panel, .react-flow__controls, .react-flow__minimap",
          ),
      );
    },
    {
      x: paneBounds.x + targetPosition.x,
      y: paneBounds.y + targetPosition.y,
    },
  );
  expect(freePaneHit).toBe(true);

  const saved = waitForSuccessfulStoryboardWrite(page, '"kind":"note"');
  await noteSource.dragTo(pane, { targetPosition });
  const saveResponse = await saved;
  expect(saveResponse.status()).toBe(200);

  const createdNotes = writtenStoryboard(saveResponse).payload.nodes.filter(
    (node) => node.kind === "note",
  );
  expect(createdNotes).toHaveLength(1);
  const createdNote = createdNotes[0];
  expect(createdNote.x).toBeGreaterThan(targetPosition.x - 30);
  expect(createdNote.x).toBeLessThan(targetPosition.x + 30);
  expect(createdNote.y).toBeGreaterThan(targetPosition.y - 30);
  expect(createdNote.y).toBeLessThan(targetPosition.y + 30);

  const selectedNote = page.locator(
    `.react-flow__node[data-id="${createdNote.id}"] .storyboard-node`,
  );
  await expect(selectedNote).toHaveClass(/is-selected/);
  await expect(page.locator('[data-storyboard-node-kind="note"]')).toHaveCount(1);
  await expect(page.getByRole("status")).toContainText("Gespeichert");

  let persisted = await loadedStoryboard(page, world.id);
  expect(persisted.payload.nodes.filter((node) => node.kind === "note")).toEqual([
    expect.objectContaining({
      id: createdNote.id,
      x: createdNote.x,
      y: createdNote.y,
    }),
  ]);

  await page.reload();
  await page.getByRole("toolbar", { name: "Manuskript" }).waitFor();
  await page.getByRole("button", { name: "Storyboard", exact: true }).click();
  await page.getByRole("toolbar", { name: "Storyboard-Werkzeuge" }).waitFor();

  await expect(
    page.locator(
      `.react-flow__node[data-id="${createdNote.id}"] [data-storyboard-node-kind="note"]`,
    ),
  ).toHaveCount(1);
  persisted = await loadedStoryboard(page, world.id);
  expect(persisted.payload.nodes.find((node) => node.id === createdNote.id)).toMatchObject({
    kind: "note",
    x: createdNote.x,
    y: createdNote.y,
  });
});

test("the compact element library places a note from the keyboard", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name !== "compact",
    "The keyboard fallback is checked in the compact 390px viewport.",
  );

  // world: an empty board: exact note and card counts, geometry of the empty canvas.
  const world = await createTestWorld(page, `Storyboard Note Keyboard ${crypto.randomUUID()}`);
  await openStoryboard(page, world.id);
  const library = await openStoryboardLibrary(page);
  const noteSource = library.getByRole("button", {
    name: "Leere Notiz auf dem Storyboard platzieren",
    exact: true,
  });
  await expect(noteSource).toBeVisible();
  const canvasBounds = await page.locator(".storyboard-canvas-shell").boundingBox();
  if (!canvasBounds) throw new Error("Storyboard canvas has no browser bounds");
  await expect
    .poll(async () =>
      page.locator(".storyboard-flow .react-flow__viewport").evaluate((element) => {
        const transform = new DOMMatrixReadOnly(getComputedStyle(element).transform);
        return {
          x: Number(transform.e.toFixed(3)),
          y: Number(transform.f.toFixed(3)),
          zoom: Number(Math.hypot(transform.a, transform.b).toFixed(3)),
        };
      }),
    )
    .toEqual({ x: 0, y: 0, zoom: 1 });

  const saved = waitForSuccessfulStoryboardWrite(page, '"kind":"note"');
  await noteSource.focus();
  await expect(noteSource).toBeFocused();
  await noteSource.press("Enter");
  const saveResponse = await saved;
  expect(saveResponse.status()).toBe(200);

  const createdNotes = writtenStoryboard(saveResponse).payload.nodes.filter(
    (node) => node.kind === "note",
  );
  expect(createdNotes).toHaveLength(1);
  const createdNote = createdNotes[0];
  expect(Number.isFinite(createdNote.x)).toBe(true);
  expect(Number.isFinite(createdNote.y)).toBe(true);
  expect(createdNote.x).toBeGreaterThanOrEqual(0);
  expect(createdNote.y).toBeGreaterThanOrEqual(0);
  expect(createdNote.x).toBeGreaterThan(canvasBounds.width / 2 - 140 - 30);
  expect(createdNote.x).toBeLessThan(canvasBounds.width / 2 - 140 + 30);
  expect(createdNote.y).toBeGreaterThan(canvasBounds.height / 2 - 105 - 30);
  expect(createdNote.y).toBeLessThan(canvasBounds.height / 2 - 105 + 30);
  await expect(library).toHaveCount(0);
  await expect(
    page.locator(`.react-flow__node[data-id="${createdNote.id}"] .storyboard-node`),
  ).toHaveClass(/is-selected/);

  const persisted = await loadedStoryboard(page, world.id);
  expect(persisted.payload.nodes.filter((node) => node.kind === "note")).toEqual([
    expect.objectContaining({
      id: createdNote.id,
      x: createdNote.x,
      y: createdNote.y,
    }),
  ]);
});

test("the element library stays fully usable in the compact landscape viewport", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "Die Landscape-Abnahme setzt ihren 740-mal-390-Pixel-Viewport selbst.",
  );
  await page.setViewportSize({ width: 740, height: 390 });

  // world: twelve figures of its own, more than the library can show at this height.
  const world = await createTestWorld(page, `Storyboard Library Landscape ${crypto.randomUUID()}`);
  const worldId = encodeURIComponent(world.id);
  const storyWorldResponse = await page.request.get(`/api/state?world=${worldId}`);
  const storyWorldRevision = revisionFromEtag(storyWorldResponse.headers().etag);
  const storyWorldSaved = await page.request.put(`/api/state?world=${worldId}`, {
    headers: { "If-Match": `"${storyWorldRevision}"` },
    data: encodeStoryWorldDocument(
      {
        nodes: Array.from({ length: 12 }, (_, index) => ({
          id: `landscape-figure-${index}`,
          name: `Landscape-Figur ${index + 1}`,
          type: "person" as const,
          x: 80 + index * 20,
          y: 100 + index * 20,
        })),
        edges: [],
      },
      storyWorldRevision,
    ),
  });
  expect(storyWorldSaved.ok()).toBe(true);

  await openStoryboard(page, world.id);
  const library = await openStoryboardLibrary(page);
  const noteSource = library.getByRole("button", {
    name: "Leere Notiz auf dem Storyboard platzieren",
    exact: true,
  });
  const search = library.getByRole("searchbox", { name: "Welt durchsuchen" });
  const results = library.locator(".storyboard-search-results");
  await expect(noteSource).toBeVisible();
  await expect(search).toBeVisible();
  await expect(results).toBeVisible();
  await expectInsideViewport(library, page);
  await expectInsideViewport(noteSource, page);
  await expectInsideViewport(search, page);
  await expectInsideViewport(results, page);

  const panelMetrics = await library.evaluate((element) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
    overflowY: getComputedStyle(element).overflowY,
  }));
  expect(panelMetrics.scrollWidth).toBeLessThanOrEqual(panelMetrics.clientWidth + 1);
  // If it does not fit the height, it has to be reachable. Only both together -- too tall
  // and not scrollable -- would mean something lies behind the edge at the bottom.
  expect(
    panelMetrics.scrollHeight <= panelMetrics.clientHeight + 1 ||
      ["auto", "scroll"].includes(panelMetrics.overflowY),
  ).toBe(true);

  const resultMetrics = await results.evaluate((element) => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
    overflowY: getComputedStyle(element).overflowY,
  }));
  expect(["auto", "scroll"]).toContain(resultMetrics.overflowY);
  expect(resultMetrics.scrollHeight).toBeGreaterThan(resultMetrics.clientHeight);
  await results.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect.poll(() => results.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

  // While a search holds the groups open, their headings promise no folding (T-197).
  const heading = results.getByRole("button", { name: /^Figur/ });
  const chevron = heading.locator(".collapsible-group__chevron");
  await expect(chevron).toHaveCSS("visibility", "visible");
  await search.fill("Landscape");
  await expect(heading).toHaveAttribute("aria-disabled", "true");
  await expect(chevron).toHaveCSS("visibility", "hidden");
});

test("the focused world search stays usable with the on-screen keyboard showing", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "compact",
    "The on-screen keyboard case is checked in the 390-by-390px viewport.",
  );
  await page.setViewportSize({ width: 390, height: 390 });

  // world: an empty board: exact note and card counts, geometry of the empty canvas.
  const world = await createTestWorld(page, `Storyboard Search Keyboard ${crypto.randomUUID()}`);
  const worldId = encodeURIComponent(world.id);
  const storyWorldResponse = await page.request.get(`/api/state?world=${worldId}`);
  const storyWorldRevision = revisionFromEtag(storyWorldResponse.headers().etag);
  const storyWorldSaved = await page.request.put(`/api/state?world=${worldId}`, {
    headers: { "If-Match": `"${storyWorldRevision}"` },
    data: encodeStoryWorldDocument(
      {
        nodes: Array.from({ length: 12 }, (_, index) => ({
          id: `keyboard-figure-${index}`,
          name: `Tastatur-Figur ${index + 1}`,
          type: "person" as const,
          x: 80 + index * 20,
          y: 100 + index * 20,
        })),
        edges: [],
      },
      storyWorldRevision,
    ),
  });
  expect(storyWorldSaved.ok()).toBe(true);

  await openStoryboard(page, world.id);
  const library = await openStoryboardLibrary(page);
  const noteSource = library.getByRole("button", {
    name: "Leere Notiz auf dem Storyboard platzieren",
    exact: true,
  });
  const search = library.getByRole("searchbox", { name: "Welt durchsuchen" });
  const results = library.locator(".storyboard-search-results");
  // Before the search has the focus as well, the list scrolls in itself and not with its field.
  const unfocused = await results.evaluate((element) => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
  }));
  expect(unfocused.clientHeight).toBeGreaterThanOrEqual(44);
  expect(unfocused.scrollHeight).toBeGreaterThan(unfocused.clientHeight);
  await search.focus();
  await expect(search).toBeFocused();
  await expect(noteSource).toBeHidden();
  await expect(results).toBeVisible();
  await expectInsideViewport(search, page);
  await expectInsideViewport(results, page);

  const resultMetrics = await results.evaluate((element) => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
    overflowY: getComputedStyle(element).overflowY,
  }));
  expect(["auto", "scroll"]).toContain(resultMetrics.overflowY);
  expect(resultMetrics.clientHeight).toBeGreaterThanOrEqual(44);
  expect(resultMetrics.scrollHeight).toBeGreaterThan(resultMetrics.clientHeight);
  await results.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect.poll(() => results.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await results.evaluate((element) => {
    element.scrollTop = 0;
  });

  const firstResult = library.getByRole("button", {
    name: "Tastatur-Figur 1 auf dem Storyboard platzieren",
    exact: true,
  });
  await firstResult.scrollIntoViewIfNeeded();
  await expect(firstResult).toBeVisible();
  await expectInsideViewport(firstResult, page);
  const visibleResultIntersection = await firstResult.evaluate((element) => {
    const result = element.getBoundingClientRect();
    const scrollContainer = element.closest(".storyboard-search-results")?.getBoundingClientRect();
    if (!scrollContainer) return null;
    return {
      width: Math.max(
        0,
        Math.min(result.right, scrollContainer.right) - Math.max(result.left, scrollContainer.left),
      ),
      height: Math.max(
        0,
        Math.min(result.bottom, scrollContainer.bottom) - Math.max(result.top, scrollContainer.top),
      ),
      resultWidth: result.width,
    };
  });
  expect(visibleResultIntersection).not.toBeNull();
  expect(visibleResultIntersection?.width).toBeGreaterThanOrEqual(
    (visibleResultIntersection?.resultWidth ?? 0) - 1,
  );
  expect(visibleResultIntersection?.height).toBeGreaterThanOrEqual(44);
  const placed = waitForSuccessfulStoryboardWrite(page, '"id":"keyboard-figure-0"');
  await firstResult.click();
  expect((await placed).ok()).toBe(true);
  await expect(page.locator('[data-storyboard-node-kind="reference"]')).toHaveCount(1);
  await expect(page.locator('[data-storyboard-node-kind="reference"]')).toContainText(
    "Tastatur-Figur 1",
  );
});

test("a figure backlink opens the exact storyboard card", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "Target navigation is viewport-independent and only needs one run.",
  );

  // The side character Ada has a card on the check board of the test world.
  const world = await seedExampleWorld(page, { include: ["base", "edge"] });
  const cardLabel = world.text("card.x-ada.label");
  const boardTitle = world.text("board.x.title");
  await page.getByRole("button", { name: "Figuren", exact: true }).click();
  await page
    .locator(".story-node")
    .filter({ hasText: world.text("el.ada.name") })
    .click();

  const inspector = page.getByRole("complementary", { name: "Figuren-Inspector" });
  await inspector.getByRole("tab", { name: "Steckbrief" }).click();
  const backlink = inspector.getByRole("button", {
    name: `Storyboard – ${cardLabel} – ${boardTitle}`,
    exact: true,
  });
  await expect(backlink).toBeVisible();
  await backlink.click();

  await expect(page.getByRole("button", { name: "Storyboard", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(page.getByRole("combobox", { name: "Storyboard auswählen" })).toContainText(
    boardTitle,
  );
  const selectedCard = page.locator('[data-storyboard-node-kind="reference"].is-selected');
  await expect(selectedCard).toHaveCount(1);
  await expect(selectedCard).toContainText(cardLabel);
});

test("storyboard cards are dragged by the head; the note content stays a working surface", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "Pointer dragging only needs one run in a stable desktop viewport.",
  );

  // world: an empty board: exact note and card counts, geometry of the empty canvas.
  const world = await createTestWorld(page, `Storyboard Card Drag E2E ${crypto.randomUUID()}`);
  await openStoryboard(page, world.id);

  const placed = waitForSuccessfulStoryboardWrite(page, '"kind":"chapter"');
  await page
    .getByRole("button", {
      name: "Ohne Titel auf dem Storyboard platzieren",
      exact: true,
    })
    .click();
  const placeResponse = await placed;
  const placedNode = writtenStoryboard(placeResponse).payload.nodes.find(
    (node) => node.kind === "reference" && node.target?.kind === "chapter",
  );
  if (!placedNode) throw new Error("Placed chapter reference missing from write payload");

  const referenceCard = page.locator('[data-storyboard-node-kind="reference"]');
  await expect(referenceCard).toHaveCount(1);
  const cardBeforeDrag = await referenceCard.boundingBox();
  if (!cardBeforeDrag) throw new Error("Reference card has no browser bounds");

  const noteContent = referenceCard.locator(".cm-content");
  await expect(noteContent).toBeVisible();
  const noteBounds = await noteContent.boundingBox();
  if (!noteBounds) throw new Error("Reference note content has no browser bounds");
  expect(
    await page.evaluate(
      ({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest(".cm-content")),
      {
        x: noteBounds.x + noteBounds.width / 2,
        y: noteBounds.y + noteBounds.height / 2,
      },
    ),
  ).toBe(true);

  // The note owns its own pointer: the editor is scrollable and carries the
  // resize grip, so a drag that starts inside it must not take the card along.
  await dragBy(page, noteContent, 120, 80);
  await expect
    .poll(async () => (await referenceCard.boundingBox())?.x ?? -1)
    .toBeCloseTo(cardBeforeDrag.x, 0);

  // The head carries its kind on the left and the note's formatting bar on the right. The
  // dragging happens on the kind -- and that a graspable strip remains there at all is part
  // of the promise: if the bar grows across the whole head, there is nowhere left to take
  // hold of the card.
  const freeHeader = await referenceCard.evaluate((card) => {
    const header = card.querySelector(".storyboard-node__header")?.getBoundingClientRect();
    if (!header) throw new Error("Card header is missing");
    const format = card.querySelector(".storyboard-note-format")?.getBoundingClientRect();
    return format ? format.left - header.left : header.width;
  });
  expect(freeHeader).toBeGreaterThanOrEqual(44);

  const moved = waitForSuccessfulStoryboardWrite(page, `"id":"${placedNode.id}"`);
  await dragBy(page, referenceCard.locator(".storyboard-node__kind"), 120, 80);
  const moveResponse = await moved;
  const movedNode = writtenStoryboard(moveResponse).payload.nodes.find(
    (node) => node.id === placedNode.id,
  );
  if (!movedNode) throw new Error("Moved chapter reference missing from write payload");
  expect(movedNode.x).not.toBe(placedNode.x);
  expect(movedNode.y).not.toBe(placedNode.y);

  await expect
    .poll(async () => (await referenceCard.boundingBox())?.x ?? cardBeforeDrag.x)
    .toBeGreaterThan(cardBeforeDrag.x + 40);
  await expect
    .poll(async () => (await referenceCard.boundingBox())?.y ?? cardBeforeDrag.y)
    .toBeGreaterThan(cardBeforeDrag.y + 20);

  await page.reload();
  await page.getByRole("toolbar", { name: "Manuskript" }).waitFor();
  await page.getByRole("button", { name: "Storyboard", exact: true }).click();
  await page.getByRole("toolbar", { name: "Storyboard-Werkzeuge" }).waitFor();
  await expect(page.locator('[data-storyboard-node-kind="reference"]')).toHaveCount(1);

  const persisted = await loadedStoryboard(page, world.id);
  expect(persisted.payload.nodes.find((node) => node.id === placedNode.id)).toMatchObject({
    x: movedNode.x,
    y: movedNode.y,
  });
});

test("the mouse wheel scrolls a storyboard card's content instead of zooming", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "Mouse wheel interaction only needs one run in a stable desktop viewport.",
  );

  // world: an empty board: exact note and card counts, geometry of the empty canvas.
  const world = await createTestWorld(page, `Storyboard Wheel Scroll E2E ${crypto.randomUUID()}`);
  await openStoryboard(page, world.id);

  const saved = waitForSuccessfulStoryboardWrite(page, '"kind":"note"');
  await page
    .getByRole("toolbar", { name: "Storyboard-Werkzeuge" })
    .getByRole("button", { name: "Notiz hinzufügen", exact: true })
    .click();
  expect((await saved).ok()).toBe(true);

  const card = page.locator('[data-storyboard-node-kind="note"]');
  const cardBody = card.locator(".storyboard-node__body");
  await expect(cardBody).toBeVisible();

  // A note taller than its card, so that there is something to scroll at all.
  await card
    .getByRole("textbox", { name: "Storyboard-Notiz" })
    .fill(Array.from({ length: 40 }, (_, index) => `Zeile ${index + 1}`).join("\n"));
  await expect
    .poll(() =>
      card.evaluate((node) =>
        Math.max(
          ...[...node.querySelectorAll(".storyboard-node__body, .cm-scroller")].map(
            (element) => element.scrollHeight - element.clientHeight,
          ),
          0,
        ),
      ),
    )
    .toBeGreaterThan(0);

  const zoomBefore = await storyboardViewportZoom(page);
  await cardBody.hover();
  await page.mouse.wheel(0, 240);

  // The card reads the wheel itself. Zooming here would leave the note
  // permanently unreadable past its own bottom edge.
  await expect
    .poll(
      () =>
        card.evaluate((node) =>
          Math.max(
            ...[...node.querySelectorAll(".storyboard-node__body, .cm-scroller")].map(
              (element) => element.scrollTop,
            ),
            0,
          ),
        ),
      {
        message: "The mouse wheel over card content should scroll the card.",
      },
    )
    .toBeGreaterThan(0);
  expect(await storyboardViewportZoom(page)).toBeCloseTo(zoomBefore, 2);

  // Everywhere else the canvas keeps its wheel zoom. Outwards, because the board
  // opens at its maximum zoom and has no room left to come closer.
  const pane = page.locator(".storyboard-flow .react-flow__pane");
  const paneBounds = await pane.boundingBox();
  if (!paneBounds) throw new Error("Storyboard pane has no browser bounds");
  const freePoint = {
    x: paneBounds.x + Math.round(paneBounds.width * 0.68),
    y: paneBounds.y + Math.round(paneBounds.height * 0.26),
  };
  expect(
    await page.evaluate(({ x, y }) => {
      const target = document.elementFromPoint(x, y);
      return Boolean(
        target?.closest(".react-flow__pane") &&
          !target.closest(
            ".storyboard-empty-state, .storyboard-breadcrumb-panel, .react-flow__controls, .react-flow__minimap",
          ),
      );
    }, freePoint),
  ).toBe(true);
  await page.mouse.move(freePoint.x, freePoint.y);
  await page.mouse.wheel(0, 480);
  await expect
    .poll(() => storyboardViewportZoom(page), {
      message: "The mouse wheel over empty space should still zoom the canvas.",
    })
    .toBeLessThan(zoomBefore - 0.01);
});

test("overlapping storyboard cards keep their front-to-back order", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "Layer ordering is viewport-independent and only needs one run.",
  );

  // The layers board of the test world holds two overlapping notes, the front one a layer up.
  const world = await seedExampleWorld(page, { include: ["base", "edge"], open: false });
  const back = world.ids.cards.xLayerBack;
  const front = world.ids.cards.xLayerFront;

  await openStoryboard(page, world.id);
  await selectBoard(page, world.text("board.x-layers.title"));

  const backCard = page.locator(`.react-flow__node[data-id="${back}"]`);
  const frontCard = page.locator(`.react-flow__node[data-id="${front}"]`);
  await expect(backCard).toBeVisible();
  await expect(frontCard).toBeVisible();

  const renderedZIndex = (card: Locator) =>
    card.evaluate((element) => Number.parseInt(getComputedStyle(element).zIndex, 10));
  const renderedLayerDelta = async (back: Locator, front: Locator) => {
    const [backZIndex, frontZIndex] = await Promise.all([
      renderedZIndex(back),
      renderedZIndex(front),
    ]);
    return backZIndex - frontZIndex;
  };
  await expect.poll(() => renderedLayerDelta(backCard, frontCard)).toBeLessThan(0);

  // Both cards overlap, but this corner of the rear card remains exposed and clickable.
  await backCard.click({ position: { x: 24, y: 24 } });
  await expect(backCard.locator(".storyboard-node")).toHaveClass(/is-selected/);

  await openToolbarOverflow(page, "Storyboard-Werkzeuge");
  await expect(page.getByRole("menuitem", { name: "Element nach vorne" })).toBeEnabled();
  await page.keyboard.press("Escape");
  const moveForward = {
    click: () => openToolbarOverflow(page, "Storyboard-Werkzeuge", "Element nach vorne"),
  };
  const moveBackward = {
    click: () => openToolbarOverflow(page, "Storyboard-Werkzeuge", "Element nach hinten"),
  };

  const movedForward = waitForSuccessfulStoryboardWrite(page, `"id":"${back}"`);
  await moveForward.click();
  expect((await movedForward).ok()).toBe(true);
  await expect.poll(() => renderedLayerDelta(backCard, frontCard)).toBeGreaterThan(0);

  let persisted = await loadedStoryboard(page, world.id);
  expect(persisted.payload.nodes.find(({ id }) => id === back)?.zIndex).toBe(1);
  expect(persisted.payload.nodes.find(({ id }) => id === front)?.zIndex).toBe(0);

  const movedBackward = waitForSuccessfulStoryboardWrite(page, `"id":"${back}"`);
  await moveBackward.click();
  expect((await movedBackward).ok()).toBe(true);
  await expect.poll(() => renderedLayerDelta(backCard, frontCard)).toBeLessThan(0);

  persisted = await loadedStoryboard(page, world.id);
  expect(persisted.payload.nodes.find(({ id }) => id === back)?.zIndex).toBe(0);
  expect(persisted.payload.nodes.find(({ id }) => id === front)?.zIndex).toBe(1);

  const movedForwardForReload = waitForSuccessfulStoryboardWrite(page, `"id":"${back}"`);
  await moveForward.click();
  expect((await movedForwardForReload).ok()).toBe(true);
  await expect.poll(() => renderedLayerDelta(backCard, frontCard)).toBeGreaterThan(0);

  await page.reload();
  await page.getByRole("toolbar", { name: "Manuskript" }).waitFor();
  await page.getByRole("button", { name: "Storyboard", exact: true }).click();
  await page.getByRole("toolbar", { name: "Storyboard-Werkzeuge" }).waitFor();
  await selectBoard(page, world.text("board.x-layers.title"));

  const reloadedBackCard = page.locator(`.react-flow__node[data-id="${back}"]`);
  const reloadedFrontCard = page.locator(`.react-flow__node[data-id="${front}"]`);
  await expect(reloadedBackCard).toBeVisible();
  await expect(reloadedFrontCard).toBeVisible();
  await expect
    .poll(() => renderedLayerDelta(reloadedBackCard, reloadedFrontCard))
    .toBeGreaterThan(0);

  persisted = await loadedStoryboard(page, world.id);
  expect(persisted.payload.nodes.find(({ id }) => id === back)?.zIndex).toBe(1);
  expect(persisted.payload.nodes.find(({ id }) => id === front)?.zIndex).toBe(0);
});

test("the layer controls stay reachable in the compact storyboard", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name !== "compact",
    "This contract checks the compact 390px viewport.",
  );

  // world: an empty board: exact note and card counts, geometry of the empty canvas.
  const world = await createTestWorld(page, `Storyboard Layers Compact ${crypto.randomUUID()}`);
  await openStoryboard(page, world.id);

  const toolbar = page.getByRole("toolbar", { name: "Storyboard-Werkzeuge" });
  const addNote = toolbar.getByRole("button", { name: "Notiz hinzufügen", exact: true });
  for (let index = 0; index < 2; index += 1) {
    const saved = waitForSuccessfulStoryboardWrite(page, '"kind":"note"');
    await addNote.click();
    expect((await saved).ok()).toBe(true);
  }

  // Since T-104 the layer order waits in the toolbar's overflow menu, one click away.
  await openToolbarOverflow(page, "Storyboard-Werkzeuge");
  const moveForward = page.getByRole("menuitem", { name: "Element nach vorne" });
  const moveBackward = page.getByRole("menuitem", { name: "Element nach hinten" });
  await expect(moveForward).toBeVisible();
  await expect(moveForward).toBeDisabled();
  await expect(moveBackward).toBeVisible();
  await expect(moveBackward).toBeEnabled();
  await page.keyboard.press("Escape");
  const dimensions = await toolbar.evaluate((element) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }));
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.clientWidth + 1);
});

test("storyboard edges can be labelled, directed, reversed and reloaded", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "Native edge interaction only needs one run in a stable desktop viewport.",
  );

  // world: an empty board: exact note and card counts, geometry of the empty canvas.
  const world = await createTestWorld(page, `Storyboard Edge E2E ${crypto.randomUUID()}`);
  const edgeLabel = `führt zu ${crypto.randomUUID()}`;
  await openStoryboard(page, world.id);

  const chapterPlaced = waitForSuccessfulStoryboardWrite(page, '"kind":"chapter"');
  await page
    .getByRole("button", {
      name: "Ohne Titel auf dem Storyboard platzieren",
      exact: true,
    })
    .click();
  await chapterPlaced;
  const referenceCard = page.locator('[data-storyboard-node-kind="reference"]');
  await expect(referenceCard).toHaveCount(1);
  const referenceMoved = waitForSuccessfulStoryboardWrite(page, '"kind":"chapter"');
  await dragBy(page, referenceCard.locator(".storyboard-node__title"), -220, -80);
  await referenceMoved;

  const boardPlaced = waitForSuccessfulStoryboardWrite(page, '"kind":"storyboard"');
  await page
    .getByRole("button", {
      name: "Main Storyboard auf dem Storyboard platzieren",
      exact: true,
    })
    .click();
  await boardPlaced;
  const boardCard = page.locator('[data-storyboard-node-kind="storyboard"]');
  await expect(boardCard).toHaveCount(1);
  const boardMoved = waitForSuccessfulStoryboardWrite(page, '"kind":"storyboard"');
  await dragBy(page, boardCard.locator(".storyboard-node__title"), 220, 80);
  await boardMoved;

  const connected = waitForSuccessfulStoryboardWrite(page, '"edges":[{');
  await dragBetween(
    page,
    referenceCard.locator('.neutral-handle[data-handleid="neutral-bottom"]'),
    boardCard.locator('.neutral-handle[data-handleid="neutral-top"]'),
  );
  const connectedResponse = await connected;
  const connectedEdge = writtenStoryboard(connectedResponse).payload.edges[0];
  expect(connectedEdge).toMatchObject({ directed: false });

  const edge = page.locator(`.react-flow__edge[data-id="${connectedEdge.id}"]`);
  await clickVisibleGraphEdge(page, edge);
  const edgePath = edge.locator(".react-flow__edge-path");
  const inspector = page.getByRole("region", { name: "Verbindung" });
  await expect(inspector).toContainText("Ohne Titel ↔ Main Storyboard");

  const labelSaved = waitForSuccessfulStoryboardWrite(page, edgeLabel);
  await inspector.getByRole("textbox", { name: "Beschriftung" }).fill(edgeLabel);
  await labelSaved;

  const lineStyleSaved = waitForSuccessfulStoryboardWrite(page, '"lineStyle":"dotted"');
  await inspector.getByRole("combobox", { name: "Linienart" }).click();
  await page.getByRole("option", { name: "Gepunktet" }).click();
  await lineStyleSaved;

  const directedSaved = waitForSuccessfulStoryboardWrite(page, '"directed":true');
  await inspector.getByRole("checkbox", { name: "Gerichtet" }).check();
  const directedResponse = await directedSaved;
  const directedEdge = writtenStoryboard(directedResponse).payload.edges[0];
  expect(directedEdge).toMatchObject({ label: edgeLabel, directed: true, lineStyle: "dotted" });
  await expect(inspector).toContainText("Ohne Titel → Main Storyboard");

  const reversedSaved = waitForSuccessfulStoryboardWrite(page, edgeLabel);
  await inspector.getByRole("button", { name: "Richtung umkehren" }).click();
  const reversedResponse = await reversedSaved;
  const reversedEdge = writtenStoryboard(reversedResponse).payload.edges[0];
  expect(reversedEdge).toMatchObject({
    sourceNodeId: directedEdge.targetNodeId,
    targetNodeId: directedEdge.sourceNodeId,
    label: edgeLabel,
    directed: true,
  });
  await expect(inspector).toContainText("Main Storyboard → Ohne Titel");
  await expect(page.locator(".graph-edge-label")).toContainText(edgeLabel);
  await expect(edgePath).toHaveAttribute("marker-end", /url\(['"]?#/);
  await expect(page.locator(".react-flow__edge")).toHaveClass(/edge-line-dotted/);
  await expect(page.getByRole("status")).toContainText("Gespeichert");

  await page.reload();
  await page.getByRole("toolbar", { name: "Manuskript" }).waitFor();
  await page.getByRole("button", { name: "Storyboard", exact: true }).click();
  await page.getByRole("toolbar", { name: "Storyboard-Werkzeuge" }).waitFor();

  await expect(page.locator(".graph-edge-label")).toContainText(edgeLabel);
  await expect(page.locator(".react-flow__edge-path")).toHaveAttribute("marker-end", /url\(['"]?#/);
  const persisted = await loadedStoryboard(page, world.id);
  expect(persisted.payload.edges[0]).toMatchObject(reversedEdge);
});

test("a dragged group takes its cards along, on the way and in what is saved (T-192)", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "wide", "The whole group is in view on the wide canvas.");
  const { cards } = WORLD;
  const inside: string[] = [
    cards.noteArrival,
    cards.referenceMara,
    cards.noteRumour,
    cards.referenceArchive,
  ];
  const ids: string[] = [cards.groupActOne, ...inside, cards.noteTurn];
  type Places = Record<string, { x: number; y: number }>;

  const world = await seedExampleWorld(page);
  await openStoryboard(page, world.id);
  const card = (id: string) => page.locator(`.storyboard-flow .react-flow__node[data-id="${id}"]`);
  await expect(card(cards.groupActOne)).toBeVisible();
  const stored = async (): Promise<Places> => {
    const answer = await page.request.get(`/api/storyboards?world=${world.id}`);
    const { nodes } = ((await answer.json()) as StoryboardWireEnvelope).payload;
    return Object.fromEntries(
      nodes.filter(({ id }) => ids.includes(id)).map(({ id, x, y }) => [id, { x, y }]),
    );
  };
  /** Where the board draws the cards, in its own coordinates. */
  const shown = async (): Promise<Places> =>
    Object.fromEntries(
      await Promise.all(
        ids.map(async (id) => [
          id,
          await card(id).evaluate((element) => {
            const { e, f } = new DOMMatrixReadOnly(element.style.transform);
            return { x: e, y: f };
          }),
        ]),
      ),
    );
  const before = await stored();
  expect(Object.keys(before).sort()).toEqual([...ids].sort());
  expect(await shown()).toEqual(before);
  /** The group at `group`, its cards as far from it as before, and the other group's card at rest. */
  const together = (group: { x: number; y: number }): Places => {
    const from = before[cards.groupActOne];
    const moved = [cards.groupActOne, ...inside].map((id) => [
      id,
      { x: before[id].x + group.x - from.x, y: before[id].y + group.y - from.y },
    ]);
    return { ...before, ...Object.fromEntries(moved) };
  };

  // The board fits itself for 350 ms once it is open: two readings further apart than that.
  const viewport = page.locator(".storyboard-flow .react-flow__viewport");
  let seen: string | null = null;
  await expect
    .poll(
      async () => {
        const previous = seen;
        seen = await viewport.getAttribute("style");
        return seen === previous;
      },
      { intervals: [500] },
    )
    .toBe(true);
  // By its head: the note below fills the rest of the group and keeps the pointer for itself.
  const head = card(cards.groupActOne).locator(".storyboard-node__kind");
  await head.hover();
  const box = await head.boundingBox();
  if (!box) throw new Error("the group's head has no box");
  const grab = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.down();
  await page.mouse.move(grab.x + 60, grab.y + 40, { steps: 6 });
  await expect
    .poll(async () => (await shown())[cards.groupActOne].x)
    .toBeGreaterThan(before[cards.groupActOne].x + 20);
  const onTheWay = await shown();
  expect(onTheWay).toEqual(together(onTheWay[cards.groupActOne]));
  expect(await stored()).toEqual(before);

  await page.mouse.up();
  await expect.poll(stored).not.toEqual(before);
  const after = await stored();
  expect(after[cards.groupActOne].x).toBeGreaterThan(before[cards.groupActOne].x + 20);
  expect(after[cards.groupActOne].y).toBeGreaterThan(before[cards.groupActOne].y);
  expect(after).toEqual(together(after[cards.groupActOne]));

  await openStoryboard(page, world.id);
  await expect(card(cards.groupActOne)).toBeVisible();
  expect(await shown()).toEqual(after);
});

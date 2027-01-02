import type { Locator, Page } from "@playwright/test";
import { syncAvailability } from "./support/device-sync";
import { seedExampleWorld } from "./support/example-world";
import { expect, test } from "./support/world-fixture";

const DIALOG = "Versionen & Sicherungen";

/** The shared test world, open on its first chapter; `original` is that chapter's text. */
async function openWorld(page: Page, title: string) {
  const world = await seedExampleWorld(page, { title: `${title} ${crypto.randomUUID()}` });
  const chapters = await storedBodies(page, world.id);
  const original = chapters[0];
  await expect(page.getByLabel("Kapiteltext")).toContainText(original.split("\n")[0]);
  return { ...world, chapters, original };
}

async function storedBodies(page: Page, worldId: string): Promise<string[]> {
  const stored = await (await page.request.get(`/api/manuscript?world=${worldId}`)).json();
  return stored.payload.chapters.map((chapter: { body: string }) => chapter.body);
}

// Holding a version is a save, a snapshot and a fresh read of the list, in that order; the
// notice only follows the read. All of it takes as long as the world is big and the runner is
// slow, so the test waits for the server's answers instead of a fixed 5 s window and then expects
// the notice straight away (D-CI-49641840292-1, T-243).
async function holdVersion(page: Page, dialog: Locator) {
  const snapshot = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/backup",
  );
  // The list may still be loading from opening the dialog; only a read sent after the
  // snapshot answered is the one the notice waits for.
  let answered = false;
  void snapshot.then(() => {
    answered = true;
  });
  const listed = page.waitForRequest(
    (request) =>
      answered && request.method() === "GET" && new URL(request.url()).pathname === "/api/history",
  );
  await dialog.getByRole("button", { name: "Version festhalten", exact: true }).click();
  expect((await snapshot).ok()).toBeTruthy();
  const read = await (await listed).response();
  expect(read?.ok()).toBeTruthy();
}

// On a compact screen the sheet slides up from the bottom edge. A click while it moves can land
// below the target: the macOS run clicked a state at y=840 of 844, which then came to rest near
// y=670, and nothing was selected. A click on the close button can miss the same way (T-366, T-647).
// The sheet itself carries the entry. Waiting for its descendants too failed on macOS: a button
// enabled meanwhile fades its colours, moves nothing, and a replaced fade rejects `finished` with
// an AbortError; a spinner there would never finish.
async function settled(sheet: Locator) {
  await sheet.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished)),
  );
  expect(await sheet.evaluate((element) => element.getAnimations().length)).toBe(0);
}

/** The dialog, open and at rest. Every test that clicks in it gets it from here. */
async function openedDialog(page: Page) {
  const dialog = page.getByRole("dialog", { name: DIALOG, exact: true });
  await expect(dialog).toBeVisible();
  await settled(dialog);
  return dialog;
}

async function openFromMenu(page: Page) {
  await page.getByRole("button", { name: "Mehr", exact: true }).click();
  // The menu is a sheet of its own there and slides up like the dialog.
  await settled(page.locator(".ui-sheet, .ui-popover").filter({ has: page.getByRole("menu") }));
  await page.getByRole("menuitem", { name: DIALOG, exact: true }).click();
  return openedDialog(page);
}

async function openPalette(page: Page) {
  await page.keyboard.press("Control+KeyK");
  await expect(page.getByRole("heading", { name: "Suchen & Befehle" })).toBeVisible();
}

test("The menu groups the actions and keeps none of the old entries", async ({ page }) => {
  await openWorld(page, "Menü");
  await page.getByRole("button", { name: "Mehr", exact: true }).click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem")).toHaveText([
    "Zur Weltauswahl",
    "Welt umbenennen",
    DIALOG,
    "Projekt exportieren",
    "Erste Schritte",
    /^(Dunkel|Hell)$/,
  ]);
  await expect(menu.getByRole("separator")).toHaveCount(2);
  for (const old of ["Verlauf", "Arbeitsstand sichern", "Sicherungen", "Cloud-Synchronisation"]) {
    await expect(menu.getByRole("menuitem", { name: old, exact: true })).toHaveCount(0);
  }
  // "Abmelden" only appears behind a login, which this suite has none of (D-T-87-A2).
});

test("A held version restores the exact earlier text and keeps the state it replaced", async ({
  page,
}) => {
  const changed = "Am Abend war der Hafen leer.";
  const world = await openWorld(page, "Versionen");
  const dialog = await openFromMenu(page);
  await expect(dialog.getByRole("tab", { name: "Versionen", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await dialog.getByLabel("Was hat sich geändert?").fill("Hafen am Morgen");
  await holdVersion(page, dialog);
  await expect(dialog).toContainText("Version festgehalten.");
  const states = dialog.getByRole("navigation", { name: "Stände" });
  const held = states.getByRole("button", { name: /· Hafen am Morgen/ });
  await expect(held).toHaveCount(1);
  // Holding on again without a change records nothing, says so and keeps the note.
  // Quiltor makes a version of its own beside these (T-233), whenever its worker gets to it.
  const own = { hasNotText: /Automatische Sicherung/ };
  const stateCount = await states.getByRole("button").filter(own).count();
  await dialog.getByLabel("Was hat sich geändert?").fill("Nochmal");
  await holdVersion(page, dialog);
  await expect(dialog).toContainText("Seit der letzten Version hat sich nichts geändert.");
  await expect(dialog.getByLabel("Was hat sich geändert?")).toHaveValue("Nochmal");
  await expect(states.getByRole("button").filter(own)).toHaveCount(stateCount);
  await dialog.getByLabel("Was hat sich geändert?").fill("");
  await dialog.getByRole("button", { name: "Dialog schließen", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  const editor = page.getByLabel("Kapiteltext");
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      response.url().includes(`/api/manuscript?world=${world.id}`) &&
      response.request().postData()?.includes(changed) === true,
  );
  await editor.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type(changed);
  expect((await saved).ok()).toBeTruthy();
  await expect(editor).toHaveText(changed);

  await openFromMenu(page);
  await states.getByRole("button", { name: /· Hafen am Morgen/ }).click();
  await dialog.getByRole("button", { name: "Diese Version wiederherstellen", exact: true }).click();
  const confirmation = page.getByRole("alertdialog", { name: "Version wiederherstellen" });
  const restored = page.waitForResponse(
    (response) => response.url().includes("/api/history/restore") && response.status() === 200,
  );
  await confirmation.getByRole("button", { name: "Wiederherstellen", exact: true }).click();
  await restored;
  await expect(dialog).toContainText("Version wiederhergestellt.");
  // The replaced state is a version of its own: the held one plus one more, named for what it is.
  await expect(states.getByRole("button").filter(own)).toHaveCount(3);
  await expect(
    states.getByText(/^Vor Wiederherstellung, \d{2}\.\d{2}\.\d{4}, \d{2}:\d{2}$/),
  ).toHaveCount(1);
  expect(await storedBodies(page, world.id)).toEqual(world.chapters);

  await dialog.getByRole("button", { name: "Quiltor neu laden", exact: true }).click();
  // One line of the editor per line of the chapter, and no text between them.
  await expect(editor).toHaveText(world.original.replaceAll("\n", ""));
  const again = await openFromMenu(page);
  await expect(
    again.getByRole("navigation", { name: "Stände" }).getByRole("button").filter(own),
  ).toHaveCount(3);
});

test("The automatic backups tab explains its interval and restores a backup", async ({ page }) => {
  const world = await openWorld(page, "Sicherungen");
  const list = await (await page.request.get(`/api/backups?world=${world.id}`)).json();
  expect(list.backups.length).toBeGreaterThan(0);
  const dialog = await openFromMenu(page);
  await dialog.getByRole("tab", { name: "Automatische Sicherungen", exact: true }).click();
  await expect(dialog).toContainText(
    "Quiltor sichert dein Projekt beim Speichern automatisch, höchstens alle 5 Minuten. Die letzten 40 Sicherungen bleiben erhalten.",
  );
  await expect(dialog).toContainText("Letzte erfolgreiche Sicherung");
  await dialog.locator(".backup-list-item").first().click();
  await dialog.getByRole("button", { name: "Sicherung wiederherstellen", exact: true }).click();
  const confirmed = page.waitForResponse(
    (response) => response.url().endsWith("/api/backups/restore") && response.status() === 200,
  );
  const hold = page
    .getByRole("alertdialog", { name: "Sicherung wiederherstellen", exact: true })
    .getByRole("button", {
      name: "Sicherung wiederherstellen – gedrückt halten zum Bestätigen",
      exact: true,
    });
  await hold.focus();
  await page.keyboard.down("Space");
  await confirmed;
  await page.keyboard.up("Space");
  await expect(dialog).toHaveCount(0);
});

test("The sync tab sets up a target and then shows it as set up", async ({ page }) => {
  // The remote side is stubbed as in cloud-workflow.spec.ts; the target itself is stored for real.
  const endpoint = "https://abgleich.example.test";
  let setUp = false;
  await page.route("**/api/backup/login?*", (route) =>
    setUp
      ? route.fulfill({ json: { ok: true, configured: true, endpoint, signedIn: true } })
      : route.continue(),
  );
  await page.route("**/api/sync?*", (route) =>
    setUp
      ? route.fulfill({
          json: {
            ok: true,
            configured: true,
            endpoint,
            mode: "manual",
            state: "synced",
            localFingerprint: "a".repeat(64),
            baseGeneration: 1,
            remote: { generation: 1, snapshotId: "b".repeat(64) },
            lastSyncedAt: "2026-11-01T13:40:00Z",
          },
        })
      : route.continue(),
  );
  const world = await openWorld(page, "Abgleich");
  const dialog = await openFromMenu(page);
  await dialog.getByRole("tab", { name: "Mit anderen Geräten abgleichen", exact: true }).click();
  await expect(dialog).toContainText("Noch kein Abgleich eingerichtet.");
  await expect(dialog).toContainText(
    "Ohne Abgleich bleibt alles nutzbar; Projekte lassen sich auch per Export übertragen.",
  );
  await dialog.getByLabel("Adresse des Servers").fill(endpoint);
  const stored = page.waitForResponse(
    (response) =>
      response.url().includes("/api/sync/target") && response.request().method() === "POST",
  );
  setUp = true;
  await dialog.getByRole("button", { name: "Abgleich einrichten", exact: true }).click();
  const storedResponse = await stored;
  expect(storedResponse.ok(), await storedResponse.text()).toBeTruthy();
  await expect(dialog).toContainText("Ziel gespeichert.");
  await expect(dialog).not.toContainText("Noch kein Abgleich eingerichtet.");
  await expect(dialog.getByRole("status").filter({ hasText: "abgeglichen" })).toHaveText(
    "Projektstand mit der Cloud abgeglichen",
  );
  await expect(dialog).toContainText(endpoint);
  await expect(
    dialog.getByRole("button", { name: "Jetzt synchronisieren", exact: true }),
  ).toBeVisible();
  const target = await (await page.request.get(`/api/sync/target?world=${world.id}`)).json();
  expect(target).toMatchObject({ backupUrl: endpoint, source: "world" });

  // Removing the target is part of the form: it applies at once, with no confirmation,
  // because entering the address again undoes it.
  setUp = false;
  await dialog.getByText("Ziel ändern", { exact: true }).click();
  const removed = page.waitForResponse(
    (response) =>
      response.url().includes("/api/sync/target") && response.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "Ziel entfernen", exact: true }).click();
  expect((await removed).ok()).toBeTruthy();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(dialog).toContainText("Ziel entfernt.");
  const cleared = await (await page.request.get(`/api/sync/target?world=${world.id}`)).json();
  expect(cleared).toMatchObject({ source: "none" });
});

test("Palette entries open their tab and the shortcut lands in the note field", async ({
  page,
}) => {
  await syncAvailability(page, true);
  await openWorld(page, "Palette");
  for (const [command, tab] of [
    ["Versionen öffnen", "Versionen"],
    ["Version festhalten", "Versionen"],
    ["Automatische Sicherungen öffnen", "Automatische Sicherungen"],
    ["Mit anderen Geräten abgleichen", "Mit anderen Geräten abgleichen"],
  ] as const) {
    await openPalette(page);
    await page
      .getByRole("dialog")
      .getByRole("option", { name: new RegExp(command) })
      .click();
    const dialog = await openedDialog(page);
    await expect(dialog.getByRole("tab", { name: tab, exact: true })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await dialog.getByRole("button", { name: "Dialog schließen", exact: true }).click();
    await expect(dialog).toHaveCount(0);
  }
  await page.getByLabel("Kapiteltext").click();
  await page.keyboard.press("ControlOrMeta+Shift+KeyS");
  const dialog = await openedDialog(page);
  await expect(dialog.getByRole("tab", { name: "Versionen", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(dialog.getByLabel("Was hat sich geändert?")).toBeFocused();
});

test("The dialog closes while the sync tab is still loading", async ({ page }) => {
  // The sync tab's first load once counted as a sync in flight, and the close button did nothing
  // until it ended. Holding the load open makes that window as long as a slow machine can.
  await syncAvailability(page, true);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let loading = false;
  await page.route("**/api/sync/target**", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    loading = true;
    await held;
    await route.continue().catch(() => {});
  });
  await openWorld(page, "Laden");
  await openPalette(page);
  await page
    .getByRole("dialog")
    .getByRole("option", { name: /Mit anderen Geräten abgleichen/ })
    .click();
  const dialog = await openedDialog(page);
  await expect(dialog.getByText("Cloud-Stand wird geprüft …")).toBeVisible();
  await expect.poll(() => loading).toBe(true);
  await dialog.getByRole("button", { name: "Dialog schließen", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  release();
});

test("Without device sync there is no sync tab, palette entry or address field", async ({
  page,
}) => {
  await syncAvailability(page, false);
  await openWorld(page, "Gehostet");
  const dialog = await openFromMenu(page);
  await expect(dialog.getByRole("tab")).toHaveText(["Versionen", "Automatische Sicherungen"]);
  await dialog.getByRole("button", { name: "Dialog schließen", exact: true }).click();
  await openPalette(page);
  const palette = page.getByRole("dialog");
  await expect(palette.getByRole("option", { name: /Versionen öffnen/ })).toHaveCount(1);
  await expect(palette.getByRole("option", { name: /Mit anderen Geräten abgleichen/ })).toHaveCount(
    0,
  );
  await page.keyboard.press("Escape");
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Welt öffnen" })).toBeVisible();
  await page.getByRole("button", { name: "Neue Welt", exact: true }).click();
  await expect(page.getByLabel("Titel der Welt oder des Buches")).toBeVisible();
  await expect(page.getByLabel("Cloud-Backup (optional)")).toHaveCount(0);
});

test("With device sync the new world form asks for an address", async ({ page }) => {
  // Counterpart to the hosted case: the field is missing because of the flag, not by default.
  await syncAvailability(page, true);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Welt öffnen" })).toBeVisible();
  await page.getByRole("button", { name: "Neue Welt", exact: true }).click();
  await expect(page.getByLabel("Cloud-Backup (optional)")).toBeVisible();
});

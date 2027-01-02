import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { mockRequiredWorldDocuments } from "./support/application-api";
import { seedManuscriptWorld } from "./support/seed";
import { expect, test } from "./support/world-fixture";

// T-439. The server's half is tests/python/test_damaged_world.py; here its answers are given,
// because no request of the suite may break a world's file.
const BAR = "Die Datei dieser Welt ist beschädigt. Quiltor legt keine neuen Sicherungen an";
const BOOK = { chapters: [{ id: "c1", title: "Eins", body: "Nebel.", note: "" }] };

test("a world found damaged while open offers the text of this window", async ({ page }) => {
  await seedManuscriptWorld(page, "Beschädigt", BOOK);
  await page.route("**/api/manuscript*", async (route) => {
    if (route.request().method() === "GET") return route.fallback();
    const response = await route.fetch();
    const answer = (await response.json()) as object;
    return route.fulfill({ response, json: { ...answer, health: "damaged" } });
  });
  await page.getByRole("textbox", { name: "Kapiteltitel" }).fill("Nur im Fenster");
  const bar = page.getByRole("alert").filter({ hasText: BAR });
  await expect(bar).toBeVisible();
  await expect(bar).toContainText("Lade deinen Text jetzt herunter.");
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  // Once the file can no longer be read, the window still hands out what it holds.
  await page.unroute("**/api/manuscript*");
  await page.route("**/api/{manuscript,state,storyboards}*", (route) =>
    route.fulfill({
      status: 500,
      json: { ok: false, error: { code: "world.damaged", retryable: false } },
    }),
  );
  await bar.getByRole("button", { name: "Text herunterladen" }).click();
  const dialog = page.getByRole("dialog", { name: "Text dieser Welt herunterladen" });
  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Manuskripttext herunterladen" }).click();
  expect(readFileSync(await (await download).path(), "utf8")).toContain("Nur im Fenster");
});

test("a damaged world that does not open says so and offers no text", async ({ page }) => {
  const world = await seedManuscriptWorld(page, "Beschädigt", BOOK, { open: false });
  await page.route("**/api/{manuscript,state,storyboards}*", (route) =>
    route.fulfill({
      status: 500,
      json: {
        ok: false,
        error: { code: "world.damaged", retryable: false, params: { operation: "open" } },
      },
    }),
  );
  await page.goto(`/?world=${world.id}`);
  await expect(
    page.getByText("Diese Welt ist beschädigt und lässt sich nicht öffnen."),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Text herunterladen" })).toHaveCount(0);
});

test("no version is kept of a damaged world, and the reason is said", async ({ page }) => {
  await seedManuscriptWorld(page, "Beschädigt", BOOK);
  await page.route("**/api/backup", (route) =>
    route.request().method() === "GET"
      ? route.fallback()
      : route.fulfill({
          status: 500,
          json: {
            ok: false,
            error: { code: "world.damaged", retryable: false, params: { operation: "version" } },
          },
        }),
  );
  await page.getByRole("button", { name: "Mehr", exact: true }).click();
  await page.getByRole("menuitem", { name: "Versionen & Sicherungen" }).click();
  await page
    .getByRole("button", { name: /Version (festhalten|anlegen)|Festhalten/ })
    .first()
    .click();
  await expect(
    page.getByText("Es wurde keine Version angelegt, weil die Datei dieser Welt beschädigt ist."),
  ).toBeVisible();
});

// T-439-2: a world whose file cannot be read stays in the list and is brought back from there.
// The list, the stored states and the restore are given; the server's half is
// tests/python/test_damaged_world_recovery.py.
const LISTED =
  "Beschädigt · Diese Welt lässt sich nicht öffnen. Du kannst sie aus einem gespeicherten Stand wiederherstellen.";
const STATES = {
  ok: true,
  title: "Kaputte Welt",
  versions: [
    { id: "v-1", created: "2026-11-30T18:00:00", message: "Vor dem Umzug", kind: "manual" },
  ],
  historyAvailable: true,
  local: [{ name: "backup-1.sqlite3", created: "2026-12-01T09:00:00", size: 40960 }],
};

/** Lists the world as damaged until `healed` says otherwise; `gone` leaves it out. */
async function listAsDamaged(page: Page, id: string, state: { healed: boolean; gone: boolean }) {
  await page.route("**/api/worlds", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const answer = (await response.json()) as { worlds: Array<Record<string, unknown>> };
    const worlds = answer.worlds
      .filter((world) => !(state.gone && world.id === id))
      .map((world) =>
        world.id === id && !state.healed ? { ...world, damaged: true, restorable: true } : world,
      );
    return route.fulfill({ response, json: { ...answer, worlds } });
  });
}

test("a damaged world stays in the list and is restored from a local backup", async ({ page }) => {
  // Its own title: the world opened at the end must be this one, not a namesake of another test.
  const title = `Kaputte Welt ${Date.now().toString(36)}`;
  const world = await seedManuscriptWorld(page, title, BOOK, { open: false });
  const state = { healed: false, gone: false };
  await listAsDamaged(page, world.id, state);
  await page.route("**/api/backups/damaged?*", (route) => route.fulfill({ json: STATES }));
  let asked: unknown;
  await page.route("**/api/backups/damaged/restore", (route) => {
    asked = route.request().postDataJSON();
    state.healed = true;
    return route.fulfill({ json: { ok: true, restored: true } });
  });
  await page.goto("/");
  const entry = page.getByRole("button", { name: `${title} – Beschädigt – Wiederherstellen…` });
  await expect(entry).toBeVisible();
  await expect(page.getByText(LISTED)).toBeVisible();

  await entry.click();
  const dialog = page.getByRole("dialog", { name: `„${title}“ wiederherstellen` });
  await expect(dialog.getByRole("region", { name: "Versionen" })).toContainText("Vor dem Umzug");
  const local = dialog.getByRole("region", { name: "Lokale Sicherungen" });
  await local.getByRole("button", { name: /^Lokale Sicherungen: .* – Wiederherstellen$/ }).click();

  await expect(
    page.getByText("Die Welt ist wiederhergestellt. Die beschädigte Datei ist aufgehoben."),
  ).toBeVisible();
  expect(asked).toEqual({ worldId: world.id, source: "local", ref: "backup-1.sqlite3" });
  await expect(page.getByText(LISTED)).toHaveCount(0);
  await page.getByRole("button", { name: `${title} – Welt öffnen` }).click();
  await expect(page.getByRole("toolbar", { name: "Manuskript" })).toBeVisible();
});

test("a damaged world without any stored state says so", async ({ page }) => {
  const world = await seedManuscriptWorld(page, "Kaputte Welt", BOOK, { open: false });
  await listAsDamaged(page, world.id, { healed: false, gone: false });
  await page.route("**/api/backups/damaged?*", (route) =>
    route.fulfill({
      json: { ok: true, title: "Kaputte Welt", versions: [], historyAvailable: true, local: [] },
    }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Kaputte Welt – Beschädigt – Wiederherstellen…" }).click();
  const dialog = page.getByRole("dialog", { name: "„Kaputte Welt“ wiederherstellen" });
  await expect(
    dialog.getByText("Für diese Welt gibt es keinen Stand zum Wiederherstellen."),
  ).toBeVisible();
  await expect(dialog.getByRole("button", { name: /– Wiederherstellen$/ })).toHaveCount(0);
});

test("a damaged world is purged only after holding the confirmation", async ({ page }) => {
  const world = await seedManuscriptWorld(page, "Kaputte Welt", BOOK, { open: false });
  const state = { healed: false, gone: false };
  await listAsDamaged(page, world.id, state);
  let asked: unknown;
  await page.route("**/api/worlds/purge-damaged", (route) => {
    asked = route.request().postDataJSON();
    state.gone = true;
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Kaputte Welt – Endgültig löschen…" }).click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation).toContainText(
    "Auch alle Versionen, Sicherungen und die beschädigte Datei werden gelöscht.",
  );
  const hold = confirmation.getByRole("button", {
    name: "Endgültig löschen – gedrückt halten zum Bestätigen",
    exact: true,
  });
  await hold.click();
  expect(asked).toBeUndefined();
  await hold.focus();
  await page.keyboard.down("Space");
  await expect(page.getByText(LISTED)).toHaveCount(0);
  await page.keyboard.up("Space");
  expect(asked).toEqual({ id: world.id });
  // Other tests leave healthy worlds of the same title on the server; this one is gone.
  await expect(page.getByRole("button", { name: "Kaputte Welt – Endgültig löschen…" })).toHaveCount(
    0,
  );
});

// T-522: another program holds the world's file. The server's half is
// tests/python/test_held_world.py.
test("a world another program holds is listed and only opens", async ({ page }) => {
  const hint = "Wird gerade von einem anderen Programm benutzt";
  const held = { id: "c".repeat(32), backupUrl: "", updated: "2026-12-01T10:00:00", held: true };
  await page.route("**/api/worlds", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ json: { ok: true, worlds: [{ ...held, title: "Der Hafen" }] } })
      : route.fallback(),
  );
  await page.route("**/api/worlds/trash", (route) =>
    route.fulfill({
      json: {
        ok: true,
        worlds: [{ ...held, title: "Die Mole", deletedAt: "2026-12-01T09:00:00+01:00" }],
      },
    }),
  );
  // Opening is refused, so none of these is asked for; a world that did open would be empty.
  await mockRequiredWorldDocuments(page, {
    manuscript: { chapters: [], words: [], activeSymbols: [] },
    storyWorld: { nodes: [], edges: [], timeline: [], presence: [] },
  });
  await page.route("**/api/worlds/open", (route) =>
    route.fulfill({
      status: 503,
      json: { ok: false, error: { code: "storage.locked", retryable: true } },
    }),
  );
  await page.goto("/");
  const entry = page.getByRole("button", { name: `Der Hafen – ${hint} – Welt öffnen` });
  await expect(entry).toBeVisible();
  await expect(page.getByText(hint)).toBeVisible();
  // Opening is the only thing offered: no second button in the row.
  const row = page.getByRole("listitem").filter({ hasText: "Der Hafen" });
  await expect(row.getByRole("button")).toHaveCount(1);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  await entry.click();
  // The picker has no draft to rescue: its own advice, not the editor's (T-439-2).
  await expect(page.getByRole("alert")).toContainText("von einem anderen Programm gesperrt");
  await expect(page.getByRole("alert")).not.toContainText("Entwurf");
  await expect(entry).toBeVisible();

  await page.getByRole("button", { name: "Papierkorb", exact: true }).click();
  const trashed = page.getByRole("dialog").getByRole("listitem").filter({ hasText: "Die Mole" });
  await expect(trashed).toContainText(hint);
  await expect(
    trashed.getByRole("button", { name: "Wiederherstellen", exact: true }),
  ).toBeDisabled();
  await expect(
    trashed.getByRole("button", { name: "Endgültig löschen", exact: true }),
  ).toBeDisabled();
});

// T-447: a restore or sync whose answer is lost. The page says that the outcome is unclear, looks
// at what is stored, names a changed state by itself and loads it only on a click. The server is
// the real one; only answers are dropped. The remote side of a sync is stubbed, its effect on the
// stored documents is written for real.
import AxeBuilder from "@axe-core/playwright";
import type { Page, Route } from "@playwright/test";
import type { FigureState } from "../../packages/client/src/modules/story-world";
import type { StoryboardState } from "../../packages/client/src/modules/storyboard/model";
import { encodeManuscriptV1 } from "../../packages/client/src/platform/contracts/v1/manuscript";
import { encodeStoryboardsV1 } from "../../packages/client/src/platform/contracts/v1/storyboards";
import { encodeStoryWorldV1 } from "../../packages/client/src/platform/contracts/v1/storyWorld";
import { editor, type } from "./support/lost-answers";
import { putVersioned } from "./support/seed";
import { openToolbarOverflow } from "./support/toolbar-overflow";
import { createTestWorld, expect, test } from "./support/world-fixture";

// The looks are up to a minute apart.
test.describe.configure({ timeout: 120_000 });

const DIALOG = "Versionen & Sicherungen";
const UNCLEAR = /Es ist unklar, ob wiederhergestellt wurde/;
const SYNC_UNCLEAR = /Es ist unklar, ob abgeglichen wurde/;
const CHANGED = /Hier siehst du noch den alten/;
const UNSAVED = /Vergleiche beide Fassungen\./;
/** The looks come 3, 8 and 20 seconds after the attempt, 5 seconds apart. */
const NEXT_LOOK = { timeout: 25_000 };

const strip = (page: Page) => page.locator(".app-notice");
const loadButton = (page: Page) => page.getByRole("button", { name: "Neuen Stand laden" });
const compareButton = (page: Page) => page.getByRole("button", { name: "Fassungen vergleichen" });
const conflict = (page: Page) =>
  page
    .getByRole("dialog")
    .filter({ hasText: /Fassung/ })
    .first();

const manuscript = (body: string) => ({
  chapters: [{ id: "opening", title: "Anfang", body, note: "" }],
});
const storyWorld = (suffix: string): FigureState => ({
  nodes: [
    {
      id: "mara",
      type: "person",
      name: `Mara ${suffix}`,
      x: 80,
      y: 80,
      aliases: [
        { alias: "Möwe", source: "manual" },
        { alias: "Lotsin", source: "manual" },
      ],
    },
    { id: "harbour", type: "ort", name: `Hafen ${suffix}`, x: 300, y: 80 },
  ],
  edges: [],
});
const storyboards = (suffix: string): StoryboardState => ({
  boards: [{ id: "main-storyboard", title: `Brett ${suffix}` }],
  nodes: [],
  edges: [],
});

async function write(
  page: Page,
  id: string,
  suffix: string,
  families = ["text", "world", "boards"],
) {
  if (families.includes("text"))
    await putVersioned(page, `/api/manuscript?world=${id}`, (revision) =>
      encodeManuscriptV1(manuscript(`Text ${suffix}`), revision),
    );
  if (families.includes("world"))
    await putVersioned(page, `/api/state?world=${id}`, (revision) =>
      encodeStoryWorldV1(storyWorld(suffix), revision),
    );
  if (families.includes("boards"))
    await putVersioned(page, `/api/storyboards?world=${id}`, (revision) =>
      encodeStoryboardsV1(storyboards(suffix), revision),
    );
}

async function payload(page: Page, id: string, path: "manuscript" | "state" | "storyboards") {
  return (await (await page.request.get(`/api/${path}?world=${id}`)).json()).payload;
}

/** A world with a held version "alt" that now shows the state "jetzt". */
async function openWorld(page: Page) {
  await page.addInitScript(() => localStorage.setItem("quiltor-interface-language", "de"));
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, `Ausgang ${crypto.randomUUID()}`);
  await write(page, world.id, "alt");
  const held = await page.request.post("/api/backup", {
    data: { worldId: world.id, message: "Stand alt", push: false },
  });
  expect(held.ok(), await held.text()).toBe(true);
  await write(page, world.id, "jetzt");
  await page.goto(`/?world=${world.id}`);
  await expect(editor(page)).toHaveText("Text jetzt");
  return world.id;
}

async function openDialog(page: Page) {
  await page.getByRole("button", { name: "Mehr", exact: true }).click();
  await page.getByRole("menuitem", { name: DIALOG, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: DIALOG, exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}
async function closeDialog(page: Page) {
  const dialog = page.getByRole("dialog", { name: DIALOG, exact: true });
  await dialog.getByRole("button", { name: "Dialog schließen", exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

type Loss = "504" | "abort";
const lose = (route: Route, loss: Loss) =>
  loss === "504"
    ? route.fulfill({ status: 504, contentType: "text/html", body: "<h1>Gateway Timeout</h1>" })
    : route.abort("connectionreset");

/** Restores the held version; `serve` is what the server does before the answer is lost. */
async function restoreVersion(
  page: Page,
  serve: (route: Route) => Promise<unknown>,
  loss: Loss = "abort",
) {
  await page.route("**/api/history/restore?*", async (route) => {
    await serve(route);
    await lose(route, loss);
  });
  const dialog = await openDialog(page);
  await dialog
    .getByRole("navigation", { name: "Stände" })
    .getByRole("button", { name: /Stand alt/ })
    .click();
  await dialog.getByRole("button", { name: "Diese Version wiederherstellen", exact: true }).click();
  await page
    .getByRole("alertdialog", { name: "Version wiederherstellen" })
    .getByRole("button", { name: "Wiederherstellen", exact: true })
    .click();
  // Until then the restore is under way, and the dialog cannot be closed.
  await expect(dialog.getByText(UNCLEAR).or(dialog.getByText(CHANGED))).toBeVisible();
  return dialog;
}

async function restoreBackup(page: Page, loss: Loss) {
  await page.route("**/api/backups/restore*", async (route) => {
    expect((await route.fetch()).ok()).toBe(true);
    await lose(route, loss);
  });
  const dialog = await openDialog(page);
  await dialog.getByRole("tab", { name: "Automatische Sicherungen", exact: true }).click();
  await dialog.locator(".backup-list-item").first().click();
  await dialog.getByRole("button", { name: "Sicherung wiederherstellen", exact: true }).click();
  const confirmation = page.getByRole("alertdialog", { name: "Sicherung wiederherstellen" });
  await confirmation.getByRole("button", { name: /gedrückt halten/ }).focus();
  await page.keyboard.down("Space");
  await expect(confirmation).toHaveCount(0);
  await page.keyboard.up("Space");
  return dialog;
}

/** Stubs the remote side; `state()` is what the sync says about itself. */
async function sync(
  page: Page,
  state: () => string,
  run: () => Promise<unknown>,
  loss: Loss = "abort",
) {
  const endpoint = "https://abgleich.example.test";
  let posts = 0;
  const status = () => ({
    ok: true,
    configured: true,
    endpoint,
    mode: "manual",
    state: state(),
    localFingerprint: "a".repeat(64),
    baseGeneration: 1,
    remote: { generation: 2, snapshotId: "b".repeat(64) },
    lastSyncedAt: "2026-12-01T09:00:00Z",
  });
  await page.route("**/api/backup/login?*", (route) =>
    route.fulfill({ json: { ok: true, configured: true, endpoint, signedIn: true } }),
  );
  await page.route("**/api/sync/target?*", (route) =>
    route.fulfill({
      json: { ok: true, backupUrl: endpoint, source: "world", worldUrl: endpoint, operatorUrl: "" },
    }),
  );
  await page.route(/\/api\/sync(\?|$)/, async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: status() });
    posts += 1;
    // The first answer is lost; a second sync has nothing left to do and says so.
    if (posts > 1)
      return route.fulfill({ json: { ok: true, status: status(), reloadRequired: false } });
    await run();
    return lose(route, loss);
  });
  const dialog = await openDialog(page);
  await dialog.getByRole("tab", { name: "Mit anderen Geräten abgleichen", exact: true }).click();
  await dialog.getByRole("button", { name: "Jetzt synchronisieren", exact: true }).click();
  return dialog;
}

const serverRestores = async (route: Route) => expect((await route.fetch()).ok()).toBe(true);
const nothing = async () => undefined;

const ways: Record<string, (page: Page, id: string, loss: Loss) => Promise<unknown>> = {
  "a version": (page, _, loss) => restoreVersion(page, serverRestores, loss),
  "a backup": (page, _, loss) => restoreBackup(page, loss),
  "a sync": (page, id, loss) =>
    sync(
      page,
      () => "local-pending",
      () => write(page, id, "alt"),
      loss,
    ),
};
for (const [way, act] of Object.entries(ways))
  for (const loss of ["504", "abort"] as const)
    test(`Answer to ${way} lost (${loss}): named by itself, loaded on the click`, async ({
      page,
    }) => {
      const id = await openWorld(page);
      await act(page, id, loss);
      await expect(page.getByText(CHANGED)).toBeVisible(NEXT_LOOK);
      await expect(page.getByText(/bleibt erhalten/)).toHaveCount(0);
      await closeDialog(page);
      await expect(strip(page)).toContainText(CHANGED);
      await expect(editor(page)).toHaveText("Text jetzt");
      await loadButton(page).click();
      await expect(editor(page)).not.toHaveText("Text jetzt");
      await expect(strip(page)).toHaveCount(0);
      // The first automatic backup is of the world while it was still empty.
      await expect(editor(page)).toHaveText(
        (await payload(page, id, "manuscript")).chapters[0].body || "Schreib los …",
      );
      const { nodes } = await payload(page, id, "state");
      await page.getByRole("button", { name: "Figuren", exact: true }).click();
      const mara = page.locator('.react-flow__node[data-id="mara"]');
      if (nodes.length) await expect(mara).toContainText(nodes[0].name);
      else await expect(mara).toHaveCount(0);
      const { boards } = await payload(page, id, "storyboards");
      await page.getByRole("button", { name: "Storyboard", exact: true }).click();
      await expect(page.getByRole("combobox", { name: "Storyboard auswählen" })).toHaveText(
        boards[0].title,
      );
      // What was loaded is also what the next save builds on.
      await page.getByRole("button", { name: "Text", exact: true }).click();
      const saved = page.waitForResponse(
        (response) =>
          response.url().includes("/api/manuscript?") && response.request().method() === "PUT",
      );
      await type(page, " weiter");
      expect((await saved).status()).toBe(200);
    });

test("Typed after the loss: the text stays, the comparison opens, the server keeps its state", async ({
  page,
}) => {
  const id = await openWorld(page);
  await page.route("**/api/manuscript?*", (route) =>
    route.request().method() === "PUT" ? route.abort("connectionreset") : route.fallback(),
  );
  await restoreVersion(page, serverRestores);
  await closeDialog(page);
  await type(page, " und mehr");
  await expect(page.getByRole("alert").filter({ hasText: UNSAVED })).toBeVisible(NEXT_LOOK);
  await expect(loadButton(page)).toHaveCount(0);
  await page.unroute("**/api/manuscript?*");
  await compareButton(page).click();
  await conflict(page).getByRole("button", { name: "Gespeicherte Fassung vergleichen" }).click();
  await expect(conflict(page)).toContainText("Text jetzt und mehr");
  await expect(conflict(page)).toContainText("Text alt");
  expect((await payload(page, id, "manuscript")).chapters[0].body).toBe("Text alt");
});

test("A sync the server broke off: unclear, then its decision, no claim", async ({ page }) => {
  await openWorld(page);
  let state = "local-pending";
  const dialog = await sync(page, () => state, nothing);
  await expect(dialog.getByText(SYNC_UNCLEAR)).toBeVisible();
  await expect(dialog.getByText(/bleibt erhalten/)).toHaveCount(0);
  await expect(dialog.getByText(/aktualisiere anschließend den Status/)).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Jetzt synchronisieren" })).toBeDisabled();
  state = "conflict";
  await expect(dialog.getByText(SYNC_UNCLEAR)).toHaveCount(0, { timeout: 40_000 });
  await expect(
    dialog.getByRole("button", { name: "Cloud-Fassung zum Vergleich laden" }),
  ).toBeVisible();
});

test("A sync that only sent something: synced ends the unclear state", async ({ page }) => {
  await openWorld(page);
  let state = "local-pending";
  const dialog = await sync(
    page,
    () => state,
    async () => {
      state = "synced";
    },
  );
  await expect(dialog.getByText("Projektstand mit der Cloud abgeglichen")).toBeVisible();
  await expect(dialog.getByText(SYNC_UNCLEAR)).toHaveCount(0);
});

test("A second sync that works does not hide that the page shows the old state (F-447-8)", async ({
  page,
}) => {
  const id = await openWorld(page);
  let state = "remote-pending";
  const dialog = await sync(
    page,
    () => state,
    async () => {
      await write(page, id, "alt");
      state = "synced";
    },
  );
  await expect(dialog.getByText(CHANGED)).toBeVisible(NEXT_LOOK);
  const again = dialog.getByRole("button", { name: "Jetzt synchronisieren", exact: true });
  const worked = page.waitForResponse(
    (response) =>
      /\/api\/sync(\?|$)/.test(response.url()) && response.request().method() === "POST",
  );
  await again.click();
  expect((await worked).status()).toBe(200);
  await expect(again).toBeEnabled();
  await expect(dialog.getByText(CHANGED)).toBeVisible();
  await closeDialog(page);
  await loadButton(page).click();
  await expect(editor(page)).toHaveText("Text alt");
});

for (const width of [1440, 390])
  test.describe(`${width}px`, () => {
    test.use({ viewport: { width, height: 844 } });
    test("Comparing from inside the dialog opens a comparison that can be used (F-447-9)", async ({
      page,
    }) => {
      await openWorld(page);
      await page.route("**/api/manuscript?*", (route) =>
        route.request().method() === "PUT" ? route.abort("connectionreset") : route.fallback(),
      );
      await restoreVersion(page, serverRestores);
      await closeDialog(page);
      await type(page, " und mehr");
      const dialog = await openDialog(page);
      await expect(dialog.getByText(UNSAVED)).toBeVisible(NEXT_LOOK);
      await page.unroute("**/api/manuscript?*");
      await compareButton(page).click();
      const load = page.getByRole("button", { name: "Gespeicherte Fassung vergleichen" });
      await expect(load).toBeVisible();
      await expect(dialog).toHaveCount(0);
      await expect
        .poll(() =>
          load.evaluate((button) =>
            Boolean(button.closest("[role=dialog]")?.contains(document.activeElement)),
          ),
        )
        .toBe(true);
      await load.click();
      await expect(conflict(page)).toContainText("Text jetzt und mehr");
      await expect(conflict(page)).toContainText("Text alt");
    });
  });

test("The list of automatic backups is read again after a load (F-447-10)", async ({ page }) => {
  await openWorld(page);
  const dialog = await restoreBackup(page, "abort");
  const items = dialog.locator(".backup-list-item");
  const before = await items.count();
  await loadButton(page).click(NEXT_LOOK);
  await expect(dialog.getByText(CHANGED)).toHaveCount(0);
  // The way back: the state from before the restore.
  await expect(items).toHaveCount(before + 1);
});

test("A key in the very moment of the load is seen, not lost (F-447-11)", async ({ page }) => {
  await openWorld(page);
  await restoreVersion(page, serverRestores);
  await closeDialog(page);
  await expect(loadButton(page)).toBeVisible(NEXT_LOOK);
  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  // Holds the last answer of the load, to hand it over in the task that also brings the key.
  await page.evaluate(() => {
    const real = window.fetch;
    const held = window as unknown as { arrive?: () => void };
    let asked = 0;
    window.fetch = async (input, init) => {
      const answer = await real(input, init);
      if (!String(input).includes("/api/revisions")) return answer;
      asked += 1;
      if (asked < 2) return answer;
      const text = await answer.text();
      // Read already: a real body would take another task, in which the key is rendered.
      const read = {
        ok: true,
        status: 200,
        headers: answer.headers,
        text: () => Promise.resolve(text),
        json: () => Promise.resolve(JSON.parse(text)),
        clone: () => read,
      } as unknown as Response;
      await new Promise<void>((resolve) => {
        held.arrive = resolve;
      });
      return read;
    };
  });
  await loadButton(page).click();
  await page.waitForFunction(() => "arrive" in window);
  await page.evaluate(() => {
    document.execCommand("insertText", false, "X");
    (window as unknown as { arrive: () => void }).arrive();
  });
  await expect(strip(page).or(conflict(page)).first()).toBeVisible();
  await expect(editor(page)).toHaveText("Text jetztX");
  await expect(page.getByText("Neuer Stand geladen.")).toHaveCount(0);
});

test("A restore the server begins only after the first look is found by a later one", async ({
  page,
}) => {
  const id = await openWorld(page);
  const dialog = await restoreVersion(page, nothing);
  await expect(dialog.getByText(UNCLEAR)).toBeVisible();
  await expect(dialog.getByText(/Bei der letzten Prüfung \(\d\d:\d\d\)/)).toBeVisible();
  await write(page, id, "alt");
  await expect(dialog.getByText(CHANGED)).toBeVisible(NEXT_LOOK);
});

const fields = {
  "a figure's name": {
    open: async (page: Page) => {
      await page.getByRole("button", { name: "Figuren", exact: true }).click();
      await page.locator('.react-flow__node[data-id="mara"] .story-node').click();
      return page.getByRole("textbox", { name: "Name", exact: true });
    },
  },
  "an alias": {
    open: async (page: Page) => {
      await page.getByRole("button", { name: "Figuren", exact: true }).click();
      await page.locator('.react-flow__node[data-id="mara"] .story-node').click();
      return page.locator(".alias-input").first();
    },
  },
  "a place's name": {
    open: async (page: Page) => {
      await page.getByRole("button", { name: "Orte", exact: true }).click();
      await page
        .locator('.react-flow__node[data-id="harbour"] .story-node')
        .click({ position: { x: 12, y: 12 } });
      return page
        .locator('[aria-label="Orte-Inspector"]')
        .filter({ visible: true })
        .getByRole("textbox", { name: "Name", exact: true });
    },
  },
  "a board's title": {
    open: async (page: Page) => {
      await page.getByRole("button", { name: "Storyboard", exact: true }).click();
      await openToolbarOverflow(page, "Storyboard-Werkzeuge", "Storyboard umbenennen");
      return page.getByRole("textbox", { name: "Storyboard-Name" });
    },
  },
  "a chapter folder": {
    open: async (page: Page) => {
      const binder = page.getByRole("complementary", { name: "Kapitel" });
      await binder.getByRole("button", { name: "Ordner hinzufügen" }).click();
      return binder.getByRole("textbox", { name: "Ordnername" });
    },
  },
};
for (const [name, { open }] of Object.entries(fields))
  test(`Typed into ${name} and not left: kept, and the click leads into the comparison`, async ({
    page,
  }) => {
    const id = await openWorld(page);
    await restoreVersion(page, nothing);
    await closeDialog(page);
    const field = await open(page);
    await field.fill("Mein neuer Name");
    await write(page, id, "alt");
    // A folder is there, and unsaved, before it has its name.
    const button = loadButton(page).or(compareButton(page));
    await expect(button).toBeVisible(NEXT_LOOK);
    await expect(field).toHaveValue("Mein neuer Name");
    await expect(field).toBeFocused();
    await button.click();
    await expect(conflict(page)).toBeVisible();
    await expect(page.getByText("Text alt")).toHaveCount(0);
  });

test("An alias that is not valid: nothing is loaded, the field is named (F-447-6)", async ({
  page,
}) => {
  await openWorld(page);
  await restoreVersion(page, serverRestores);
  await closeDialog(page);
  const alias = await fields["an alias"].open(page);
  await alias.fill("Lotsin");
  await expect(loadButton(page)).toBeVisible(NEXT_LOOK);
  await loadButton(page).click();
  await expect(strip(page)).toContainText("Beende zuerst die Eingabe in diesem Feld.");
  await expect(alias).toBeFocused();
  await expect(alias).toHaveValue("Lotsin");
  await alias.fill("Möwe");
  await loadButton(page).click();
  await expect(strip(page)).toHaveCount(0);
  await expect(page.locator('.react-flow__node[data-id="mara"]')).toContainText("Mara alt");
});

test("The load keeps the open chapter open and reads the documents only once", async ({ page }) => {
  const id = await openWorld(page);
  const twoChapters = (body: string) =>
    putVersioned(page, `/api/manuscript?world=${id}`, (revision) =>
      encodeManuscriptV1(
        {
          chapters: [
            { id: "opening", title: "Anfang", body: "Text jetzt", note: "" },
            { id: "second", title: "Zweites", body, note: "" },
          ],
        },
        revision,
      ),
    );
  await twoChapters("Mitte jetzt");
  await page.reload();
  await page.getByRole("button", { name: /^2 Zweites/ }).click();
  await expect(editor(page)).toHaveText("Mitte jetzt");
  await restoreVersion(page, nothing);
  await closeDialog(page);
  await twoChapters("Mitte neu");
  await expect(loadButton(page)).toBeVisible(NEXT_LOOK);
  let reads = 0;
  page.on("request", (request) => {
    if (request.url().includes("/api/manuscript?") && request.method() === "GET") reads += 1;
  });
  await loadButton(page).click();
  await expect(editor(page)).toHaveText("Mitte neu");
  await page.waitForTimeout(1_000);
  expect(reads).toBe(1);
});

test("A new alias not yet added outlives the load", async ({ page }) => {
  await openWorld(page);
  await restoreVersion(page, serverRestores);
  await closeDialog(page);
  await fields["a figure's name"].open(page);
  await page.getByRole("button", { name: "Alias hinzufügen" }).click();
  const alias = page.locator(".alias-new-row .alias-input");
  await alias.fill("Kapitänin");
  await expect(loadButton(page)).toBeVisible(NEXT_LOOK);
  await loadButton(page).click();
  await expect(strip(page)).toHaveCount(0);
  await expect(page.locator('.react-flow__node[data-id="mara"]')).toContainText("Mara alt");
  await expect(alias).toHaveValue("Kapitänin");
});

test("A chapter title still being composed is not overwritten (F-447-6)", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Only Chromium can drive an input method (CDP).");
  await openWorld(page);
  await restoreVersion(page, serverRestores);
  await closeDialog(page);
  await expect(loadButton(page)).toBeVisible(NEXT_LOOK);
  await page.getByRole("textbox", { name: "Kapiteltitel" }).click();
  await page.keyboard.press("End");
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { selectionStart: 2, selectionEnd: 2, text: "にほ" });
  await loadButton(page).click();
  // Leaving the field ends the composition, so the title is the author's: never lost silently.
  await expect(conflict(page).or(strip(page).getByText(/Beende zuerst/))).toBeVisible();
  await expect(editor(page)).toHaveText("Text jetzt");
});

/** As a phone keyboard holds the last word: composed and on the page, not yet committed. */
async function composeWord(page: Page) {
  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { selectionStart: 5, selectionEnd: 5, text: " Wort" });
  await expect(editor(page)).toHaveText("Text jetzt Wort");
}

test("A word still composed in the text but saved does not block the load (F-447-12)", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Only Chromium can drive an input method (CDP).");
  const id = await openWorld(page);
  await restoreVersion(page, nothing);
  await closeDialog(page);
  await composeWord(page);
  await expect
    .poll(async () => (await payload(page, id, "manuscript")).chapters[0].body)
    .toBe("Text jetzt Wort");
  await write(page, id, "alt");
  await loadButton(page).click(NEXT_LOOK);
  await expect(editor(page)).toHaveText("Text alt");
  await expect(strip(page)).toHaveCount(0);
  await type(page, " weiter");
  await expect
    .poll(async () => (await payload(page, id, "manuscript")).chapters[0].body)
    .toBe("Text alt weiter");
});

test("A word composed in the text and not saved is kept for the comparison (F-447-12)", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Only Chromium can drive an input method (CDP).");
  const id = await openWorld(page);
  await restoreVersion(page, serverRestores);
  await closeDialog(page);
  await expect(loadButton(page)).toBeVisible(NEXT_LOOK);
  await composeWord(page);
  await loadButton(page).or(compareButton(page)).click();
  await conflict(page).getByRole("button", { name: "Gespeicherte Fassung vergleichen" }).click();
  await expect(conflict(page)).toContainText("Text jetzt Wort");
  await expect(conflict(page)).toContainText("Text alt");
  expect((await payload(page, id, "manuscript")).chapters[0].body).toBe("Text alt");
});

for (const where of ["the text", "a field"] as const)
  test(`Typed into ${where} while the new state is on its way: nothing is loaded`, async ({
    page,
  }) => {
    await openWorld(page);
    await restoreVersion(page, serverRestores);
    await closeDialog(page);
    const field = where === "a field" ? await fields["a figure's name"].open(page) : null;
    await expect(loadButton(page)).toBeVisible(NEXT_LOOK);
    let arrive!: () => void;
    const held = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    await page.route("**/api/storyboards?*", async (route) => {
      if (route.request().method() === "GET") await held;
      return route.fallback();
    });
    const asked = page.waitForRequest("**/api/storyboards?*");
    await loadButton(page).click();
    await asked;
    await expect(loadButton(page)).toBeDisabled();
    if (field) await field.fill("Mein neuer Name");
    else await type(page, " und mehr");
    arrive();
    if (field) await expect(page.locator(".react-flow__node").first()).toContainText("Mein neuer");
    else await expect(editor(page)).toHaveText("Text jetzt und mehr");
    await expect(strip(page).or(conflict(page)).first()).toBeVisible();
    await expect(page.getByText("Neuer Stand geladen.")).toHaveCount(0);
  });

test("A restore between the reads: never a mix of two states (A)", async ({ page }) => {
  const id = await openWorld(page);
  await restoreVersion(page, serverRestores);
  await closeDialog(page);
  await expect(loadButton(page)).toBeVisible(NEXT_LOOK);
  let reads = 0;
  await page.route("**/api/manuscript?*", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    reads += 1;
    const response = await route.fetch();
    // The old text is read, then everything is replaced before the other two are.
    if (reads === 1) await write(page, id, "danach");
    return route.fulfill({ response });
  });
  await loadButton(page).click();
  await expect(editor(page)).toHaveText("Text danach");
  expect(reads).toBeGreaterThan(1);
  await page.getByRole("button", { name: "Figuren", exact: true }).click();
  await expect(page.locator('.react-flow__node[data-id="mara"]')).toContainText("Mara danach");
});

test("Another tab saved and that was loaded; the restore arriving later is still found (B)", async ({
  page,
}) => {
  const id = await openWorld(page);
  await restoreVersion(page, nothing);
  await closeDialog(page);
  await write(page, id, "nebenan", ["text"]);
  await loadButton(page).click(NEXT_LOOK);
  await expect(editor(page)).toHaveText("Text nebenan");
  await expect(strip(page)).toHaveCount(0);
  await write(page, id, "alt");
  await expect(loadButton(page)).toBeVisible({ timeout: 60_000 });
});

test("Saved here while another tab saved the world: the new state is offered (C)", async ({
  page,
}) => {
  const id = await openWorld(page);
  await restoreVersion(page, nothing);
  await closeDialog(page);
  await page.route("**/api/manuscript?*", (route) =>
    route.request().method() === "PUT" ? route.abort("connectionreset") : route.fallback(),
  );
  await type(page, " und mehr");
  await write(page, id, "nebenan", ["world"]);
  // Without a connection the strip says that; what was found stands behind it (plan 4).
  await expect(strip(page)).toContainText("Keine Verbindung zu Quiltor");
  await page.waitForTimeout(9_000);
  await page.unroute("**/api/manuscript?*");
  await page.getByRole("button", { name: "Erneut versuchen" }).click();
  await expect(loadButton(page)).toBeVisible(NEXT_LOOK);
  expect((await payload(page, id, "manuscript")).chapters[0].body).toBe("Text jetzt und mehr");
});

test("The look fails offline and goes on online; a closed message comes back with a finding", async ({
  page,
}) => {
  const id = await openWorld(page);
  await page.route("**/api/revisions?*", (route) => route.abort("connectionreset"));
  await restoreVersion(page, nothing);
  await closeDialog(page);
  await expect(strip(page)).toContainText("Der gespeicherte Stand ließ sich gerade nicht prüfen.");
  await page.unroute("**/api/revisions?*");
  await page.getByRole("button", { name: "Stand prüfen" }).click();
  await expect(strip(page)).toContainText(/Bei der letzten Prüfung/, NEXT_LOOK);
  await page.getByRole("button", { name: "Meldung schließen" }).click();
  await expect(strip(page)).toHaveCount(0);
  await write(page, id, "alt");
  await expect(strip(page)).toContainText(CHANGED, { timeout: 60_000 });
});

test("A server without the route: unclear, no further question, the page goes on working", async ({
  page,
}) => {
  await openWorld(page);
  let asked = 0;
  await page.route("**/api/revisions?*", (route) => {
    asked += 1;
    return route.fulfill({
      status: 404,
      json: { ok: false, error: { code: "route_not_found", params: {} } },
    });
  });
  await restoreVersion(page, nothing);
  await closeDialog(page);
  await expect(strip(page)).toContainText("Der gespeicherte Stand ließ sich gerade nicht prüfen.");
  await expect(page.getByRole("button", { name: "Stand prüfen" })).toHaveCount(0);
  await page.waitForTimeout(9_000);
  expect(asked).toBe(1);
  await type(page, " weiter");
  await expect(editor(page)).toHaveText("Text jetzt weiter");
});

test("An undecided draft is offered again after the load and leads into the comparison", async ({
  page,
}) => {
  page.on("dialog", (dialog) => void dialog.accept());
  const id = await openWorld(page);
  await page.route("**/api/manuscript?*", (route) =>
    route.request().method() === "PUT" ? route.abort("connectionreset") : route.fallback(),
  );
  await type(page, " als Entwurf");
  await expect(strip(page)).toContainText(/Entwurf in diesem Browser/);
  await page.reload();
  const offer = page.getByRole("heading", { name: /Ungespeicherter Entwurf gefunden/ });
  await expect(offer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(offer).toHaveCount(0);
  await page.unroute("**/api/manuscript?*");
  await restoreVersion(page, serverRestores);
  await closeDialog(page);
  await loadButton(page).click(NEXT_LOOK);
  await expect(offer).toBeVisible();
  await page.getByRole("button", { name: "Entwurf übernehmen" }).click();
  await expect(conflict(page)).toBeVisible();
  expect((await payload(page, id, "manuscript")).chapters[0].body).toBe("Text alt");
});

for (const colorScheme of ["light", "dark"] as const)
  for (const width of [390, 360])
    test.describe(`${width}px ${colorScheme}`, () => {
      test.use({ viewport: { width, height: 844 }, colorScheme, hasTouch: true });
      test("Strip and dialog fit, with no accessibility violation", async ({ page }, testInfo) => {
        await page.addInitScript(
          (theme) => localStorage.setItem("quiltor-theme", theme),
          colorScheme,
        );
        const look = async (name: string, selector: string) => {
          await page.screenshot({
            animations: "disabled",
            path: testInfo.outputPath(`${name}.png`),
          });
          const overflow = await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          );
          expect(overflow).toBeLessThanOrEqual(0);
          const message = page.locator(".design-alert", { hasText: /unklar|gespeicherte Stand/ });
          const box = await message.last().boundingBox();
          expect(box && box.x >= 0 && box.x + box.width <= width).toBe(true);
          const { violations } = await new AxeBuilder({ page })
            .include(selector)
            .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
            .analyze();
          expect(violations).toEqual([]);
        };
        const id = await openWorld(page);
        const dialog = await restoreVersion(page, nothing);
        await expect(dialog.getByText(/Bei der letzten Prüfung/)).toBeVisible();
        await look("dialog-unclear", '[role="dialog"]');
        await closeDialog(page);
        await look("strip-unclear", ".app-notice");
        await write(page, id, "alt");
        await expect(loadButton(page)).toBeVisible(NEXT_LOOK);
        await look("strip-changed", ".app-notice");
        await page.route("**/api/manuscript?*", (route) =>
          route.request().method() === "PUT" ? route.abort("connectionreset") : route.fallback(),
        );
        await type(page, " und mehr");
        await expect(page.getByText(UNSAVED).first()).toBeVisible(NEXT_LOOK);
        await look("strip-unsaved", ".app-notice");
        await openDialog(page);
        await look("dialog-unsaved", '[role="dialog"]');
      });
    });

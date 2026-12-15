// T-427: unsaved work is kept on this device whenever the server did not confirm it, offered
// again and taken over. Local mode; the multi-user twin is tests/e2e-oidc/draft-offline.spec.ts.
import type { BrowserContext, Page } from "@playwright/test";
import { encodeManuscriptV1 } from "../../packages/client/src/platform/contracts/v1/manuscript";
import {
  chapters,
  cutOff,
  editor,
  hang,
  loseAnswers,
  openEditor,
  reconnect,
  retryButton,
  stored,
  type,
} from "./support/lost-answers";
import { putVersioned } from "./support/seed";
import { expect, registerTestWorld, test } from "./support/world-fixture";

const KEPT =
  "Keine Verbindung zu Quiltor. Deine letzten Änderungen liegen als Entwurf in diesem Browser.";
const notice = (page: Page) => page.locator(".app-notice");
const offer = (page: Page) =>
  page.getByRole("heading", { name: "Ungespeicherter Entwurf gefunden: Manuskript" });
/**
 * Waits for the offer as before (5 s) and says how long after the page's load it came (T-484).
 * The time goes into the report and the log, so a CI run shows how late a browser lets go of the
 * page before a reload. The assertion is the same as `expect(offer(page)).toBeVisible()`.
 */
const pageEvents = new WeakMap<Page, string[]>();
/** Page errors, console errors and loads of a page, for the diagnosis of a missing offer (D-593). */
function watch(page: Page) {
  const events: string[] = [];
  pageEvents.set(page, events);
  const note = (line: string) => {
    events.push(`${new Date().toISOString()} ${line.slice(0, 300)}`);
    if (events.length > 50) events.shift();
  };
  page.on("pageerror", (error) => note(`pageerror: ${error.name}: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") note(`console.error: ${message.text()}`);
  });
  page.on("load", () => note("load"));
}
test.beforeEach(({ page }) => watch(page));

/** Names and sizes of the stored drafts and the draft locks, never their contents (D-T-499). */
async function offerDiagnosis(page: Page): Promise<string> {
  const state = await page
    .evaluate(async () => {
      const keys = (storage: Storage) =>
        Object.keys(storage)
          .filter((key) => key.startsWith("quiltor.draft"))
          .map((key) => `${key} (${new Blob([storage.getItem(key) ?? ""]).size} B)`);
      const locks = await navigator.locks?.query().catch(() => undefined);
      const names = (list?: { name?: string }[]) =>
        (list ?? [])
          .map((lock) => lock.name ?? "")
          .filter((name) => name.startsWith("quiltor-draft:"));
      return {
        localStorage: keys(localStorage),
        sessionStorage: keys(sessionStorage),
        locksHeld: names(locks?.held),
        locksPending: names(locks?.pending),
        visibilityState: document.visibilityState,
        performanceNow: Math.round(performance.now()),
        // What the page's last look for drafts found (D-CI-47914924309-a).
        look: Object.fromEntries(
          Object.entries(document.documentElement.dataset).filter(([name]) =>
            name.startsWith("draft"),
          ),
        ),
      };
    })
    .catch((error: unknown) => ({ evaluateFailed: String(error).slice(0, 300) }));
  return JSON.stringify({ ...state, events: pageEvents.get(page) ?? "not watched" }, null, 2);
}

async function offerShown(page: Page) {
  try {
    await expect(offer(page)).toBeVisible();
  } catch (error) {
    // Read twice, 3 s apart: an offer that comes late shows a later look than one that never comes.
    const first = await offerDiagnosis(page);
    await page.waitForTimeout(3000);
    const diagnosis = `first:
${first}
3 s later (offer shown: ${await offer(page).isVisible()}):
${await offerDiagnosis(page)}`;
    await test
      .info()
      .attach("draft-offer-diagnosis", { body: diagnosis, contentType: "text/plain" });
    console.log(`[D-T-499] draft offer missing: ${test.info().titlePath.join(" > ")}
${diagnosis}`);
    throw error;
  }
  const ms = Math.round(await page.evaluate(() => performance.now()));
  test.info().annotations.push({ type: "offer-after-load-ms", description: String(ms) });
  console.log(`[T-484] draft offer ${ms} ms after load: ${test.info().titlePath.join(" > ")}`);
}
const drafts = (page: Page) =>
  page.evaluate(() =>
    Object.keys(localStorage)
      .filter((key) => key.startsWith("quiltor.draft.v2:local:"))
      .map((key) => JSON.parse(localStorage.getItem(key) ?? "{}").value.chapters[0].body as string),
  );
/** Every key a draft leaves in this browser, its marks included; the index is the store's own. */
const draftKeys = (page: Page) =>
  page.evaluate(() =>
    Object.keys(localStorage).filter(
      (key) => key.startsWith("quiltor.draft.") && !key.includes(":index:"),
    ),
  );

/** Opens the world in a fresh tab of the same browser and takes the offered draft over. */
async function adoptInNewTab(context: BrowserContext, worldId: string, text: string) {
  const again = await context.newPage();
  await again.goto(`/?world=${worldId}`);
  await adopt(again, text);
  return again;
}
async function adopt(page: Page, text: string) {
  await offerShown(page);
  await page.getByRole("button", { name: "Entwurf übernehmen" }).click();
  await expect(offer(page)).toHaveCount(0);
  await expect(editor(page)).toHaveText(text);
}

test.beforeEach(({ page }) => {
  // Leaving with unsaved text asks first; these tests leave on purpose.
  page.on("dialog", (dialog) => void dialog.accept());
});

test("Typed offline, reloaded: offered, taken over, saved, nothing left", async ({
  page,
  context,
}) => {
  const world = await openEditor(page);
  await context.setOffline(true);
  await type(page, " offline");
  await expect(notice(page)).toContainText(KEPT);
  // The server stays out of reach while the browser is online again: no retry gets through
  // before the reload (a retry that does is the test further down).
  await cutOff(page);
  await context.setOffline(false);
  await page.reload();
  await reconnect(page);
  await adopt(page, "Eins offline");
  expect(await stored(page, world.id)).toBe("Eins offline");
  await expect.poll(() => drafts(page)).toEqual([]);
  // Nothing of the draft is left, not even the mark of the offer that showed it.
  expect(await draftKeys(page)).toEqual([]);
  await page.reload();
  await expect(editor(page)).toHaveText("Eins offline");
  await expect(offer(page)).toHaveCount(0);
});

for (const runBeforeUnload of [false, true])
  test(`Typed without a connection, tab closed ${runBeforeUnload ? "after the question" : "without a question"}: offered in the next one`, async ({
    page,
    context,
  }) => {
    const world = await openEditor(page);
    await cutOff(page);
    await type(page, " zu");
    await expect(notice(page)).toContainText(KEPT);
    const closed = page.waitForEvent("close");
    await page.close({ runBeforeUnload });
    await closed;
    const again = await adoptInNewTab(context, world.id, "Eins zu");
    expect(await stored(again, world.id)).toBe("Eins zu");
    expect(await drafts(again)).toEqual([]);
  });

test("Reloaded within the first moment after typing: not lost", async ({ page }) => {
  const world = await openEditor(page);
  await cutOff(page);
  await type(page, " sofort");
  await page.reload();
  await reconnect(page);
  await adopt(page, "Eins sofort");
  expect(await stored(page, world.id)).toBe("Eins sofort");
});

test("A save that hangs: kept after three seconds, with what is typed meanwhile", async ({
  page,
  context,
}) => {
  const world = await openEditor(page);
  await hang(page);
  await type(page, " hängt");
  await expect.poll(() => drafts(page), { timeout: 10_000 }).toEqual(["Eins hängt"]);
  await type(page, " weiter");
  await expect.poll(() => drafts(page)).toEqual(["Eins hängt weiter"]);
  await page.close();
  const again = await adoptInNewTab(context, world.id, "Eins hängt weiter");
  expect(await stored(again, world.id)).toBe("Eins hängt weiter");
});

test("Browser back while a save hangs: offered when the world is opened again", async ({
  page,
}) => {
  const world = await openEditor(page);
  // A document of its own before it, to go back to.
  await page.goto("about:blank");
  await page.goto(`/?world=${world.id}`);
  await expect(editor(page)).toHaveText("Eins");
  await hang(page);
  const sent = page.waitForRequest((request) => request.method() === "PUT");
  await type(page, " zurück");
  await sent;
  await page.goBack();
  await reconnect(page);
  await page.goto(`/?world=${world.id}`);
  await adopt(page, "Eins zurück");
  expect(await stored(page, world.id)).toBe("Eins zurück");
});

test("The draft of a tab that is still open is offered once it is closed", async ({
  page,
  context,
}) => {
  const world = await openEditor(page);
  await cutOff(page);
  await type(page, " lebt");
  await expect(notice(page)).toContainText(KEPT);
  const second = await context.newPage();
  await second.goto(`/?world=${world.id}`);
  await expect(editor(second)).toHaveText("Eins");
  await second.waitForTimeout(500);
  await expect(offer(second)).toHaveCount(0);
  await page.close();
  await second.reload();
  await adopt(second, "Eins lebt");
});

test("Two tabs without a connection: both drafts are offered, one after the other", async ({
  page,
  context,
}) => {
  const world = await openEditor(page);
  const second = await context.newPage();
  await second.goto(`/?world=${world.id}`);
  await expect(editor(second)).toHaveText("Eins");
  for (const tab of [page, second]) await cutOff(tab);
  await type(page, " A");
  await expect(notice(page)).toContainText(KEPT);
  await type(second, " B");
  await expect(notice(second)).toContainText(KEPT);
  expect((await drafts(page)).sort()).toEqual(["Eins A", "Eins B"]);
  await page.close();
  await second.close();
  const third = await context.newPage();
  await third.goto(`/?world=${world.id}`);
  await expect(offer(third)).toBeVisible();
  await third.getByRole("button", { name: "Entwurf übernehmen" }).click();
  await expect(editor(third)).toHaveText("Eins B");
  // The older one was written on a version that is gone by now: it is compared, not saved over.
  await expect(offer(third)).toBeVisible();
  await third.getByRole("button", { name: "Entwurf übernehmen" }).click();
  await expect(third.getByRole("heading", { name: "Konflikt vergleichen" })).toBeVisible();
  expect(await stored(third, world.id)).toBe("Eins B");
});

test("Saved, then a draft on the same version taken over: compared", async ({ page, context }) => {
  const world = await openEditor(page);
  const second = await context.newPage();
  await second.goto(`/?world=${world.id}`);
  await expect(editor(second)).toHaveText("Eins");
  await cutOff(second);
  await type(second, " B");
  await expect(notice(second)).toContainText(KEPT);
  // Closed first, so that the one save below is the page's only one, and the offer follows it.
  await second.close();
  await type(page, " A");
  await expect.poll(() => stored(page, world.id)).toBe("Eins A");
  await expect(offer(page)).toBeVisible({ timeout: 10_000 });
  const taken = page.waitForResponse((answer) => answer.request().method() === "PUT");
  await page.getByRole("button", { name: "Entwurf übernehmen" }).click();
  expect((await taken).status()).toBe(409);
  await expect(page.getByRole("heading", { name: "Konflikt vergleichen" })).toBeVisible();
  expect(await stored(page, world.id)).toBe("Eins A");
});

test("Answer lost, typed on, reloaded, taken over: no conflict", async ({ page }) => {
  const world = await openEditor(page);
  const statuses = await loseAnswers(page, 1);
  await type(page, " A");
  await expect(retryButton(page)).toBeVisible();
  await page.unroute("**/api/manuscript?*");
  await cutOff(page);
  await type(page, "B");
  await expect.poll(() => drafts(page)).toEqual(["Eins AB"]);
  await page.reload();
  await reconnect(page);
  await adopt(page, "Eins AB");
  expect(statuses).toEqual([200]);
  expect(await stored(page, world.id)).toBe("Eins AB");
});

test("Answer lost, another tab wrote something newer, taken over: compared", async ({ page }) => {
  const world = await openEditor(page);
  await loseAnswers(page, 1);
  await type(page, " A");
  await expect(retryButton(page)).toBeVisible();
  await page.unroute("**/api/manuscript?*");
  await putVersioned(page, `/api/manuscript?world=${world.id}`, (revision) =>
    encodeManuscriptV1(chapters("Anderer Tab"), revision),
  );
  await page.reload();
  await offerShown(page);
  await page.getByRole("button", { name: "Entwurf übernehmen" }).click();
  await expect(page.getByRole("heading", { name: "Konflikt vergleichen" })).toBeVisible();
  expect(await stored(page, world.id)).toBe("Anderer Tab");
});

test("Only the answer was lost, then reloaded: the server has it, no offer", async ({ page }) => {
  await openEditor(page);
  await loseAnswers(page, 1);
  await type(page, " A");
  await expect(retryButton(page)).toBeVisible();
  await page.unroute("**/api/manuscript?*");
  await page.reload();
  await expect(editor(page)).toHaveText("Eins A");
  await expect.poll(() => drafts(page)).toEqual([]);
  await expect(offer(page)).toHaveCount(0);
});

test("Taken over, answer lost, offer closed, something else saved: still offered, then compared", async ({
  page,
}) => {
  const world = await openEditor(page);
  await cutOff(page);
  await type(page, " Entwurf");
  await expect(notice(page)).toContainText(KEPT);
  await page.reload();
  await reconnect(page);
  await offerShown(page);
  // The save that takes it over never reaches the server; only then is what follows a conflict.
  await cutOff(page);
  await page.getByRole("button", { name: "Entwurf übernehmen" }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toBeVisible();
  await page.getByRole("button", { name: "Dialog schließen" }).click();
  await reconnect(page);
  const saved = page.waitForResponse(
    (response) => response.request().method() === "PUT" && response.ok(),
  );
  await type(page, " anders");
  await saved;
  await expect(page.locator(".app-save-status")).toContainText("Gespeichert");
  expect(await drafts(page)).toEqual(["Eins Entwurf"]);
  await page.reload();
  await offerShown(page);
  await page.getByRole("button", { name: "Entwurf übernehmen" }).click();
  await expect(page.getByRole("heading", { name: "Konflikt vergleichen" })).toBeVisible();
  expect(await stored(page, world.id)).toBe("Eins anders");
});

/** Leaves a draft "Eins entwurf" of an earlier visit, and slows the answer to what comes next. */
async function slowTakeover(page: Page) {
  const world = await openEditor(page);
  await cutOff(page);
  await type(page, " entwurf");
  await expect(notice(page)).toContainText(KEPT);
  await page.reload();
  await reconnect(page);
  await offerShown(page);
  const puts: string[] = [];
  let answer: () => void = () => undefined;
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await page.route("**/api/manuscript?*", async (route) => {
    const request = route.request();
    if (request.method() !== "PUT") return route.fallback();
    const first = puts.push("out") === 1;
    const at = puts.length - 1;
    const response = await route.fetch();
    const text = JSON.parse(request.postData() ?? "{}").payload.chapters[0].body as string;
    puts[at] = `${request.headers()["if-match"]} ${text} ${response.status()}`;
    if (first) await answered;
    return route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Entwurf übernehmen" }).click();
  await expect.poll(() => puts.length).toBe(1);
  return { world, puts, answer };
}

test("Taking over cannot be turned away from; typing goes on afterwards", async ({ page }) => {
  const { world, answer } = await slowTakeover(page);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Dialog schließen" })).toBeDisabled();
  await page.mouse.click(5, 5);
  await page.waitForTimeout(300);
  await offerShown(page);
  answer();
  await expect(offer(page)).toHaveCount(0);
  await expect(editor(page)).toHaveText("Eins entwurf");
  await type(page, " neu");
  await expect.poll(() => stored(page, world.id)).toBe("Eins entwurf neu");
});

test("Typed while a takeover is out, whichever way: compared, neither text is lost", async ({
  page,
}) => {
  const { world, puts, answer } = await slowTakeover(page);
  await expect.poll(() => puts[0]).toContain("Eins entwurf 200");
  // Past the dialog, as a shortcut or the assistant might change the page.
  await editor(page).evaluate((element) => (element as HTMLElement).focus());
  // Cmd on a Mac: the editor binds Mod-End, and Ctrl+End moves nothing there (CI run 48082469284).
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" neu");
  await expect.poll(() => puts).toHaveLength(2);
  await expect.poll(() => puts[1]).toMatch(/Eins neu 409$/);
  // The same expected version twice: only whose line of work it is tells them apart.
  expect(puts[1].split(" ")[0]).toBe(puts[0].split(" ")[0]);
  answer();
  await expect(page.getByRole("heading", { name: "Konflikt vergleichen" })).toBeVisible();
  expect(await stored(page, world.id)).toBe("Eins entwurf");
  await page.getByRole("button", { name: "Gespeicherte Fassung laden" }).click();
  const compared = page.getByRole("dialog", { name: "Ungespeicherten Entwurf retten" });
  await expect(compared).toContainText("Eins neu");
  await expect(compared).toContainText("Eins entwurf");
});

/** A page with an undo step behind it, offered a closed tab's draft of the version it stands on. */
async function offeredOnOwnVersion(page: Page) {
  const world = await openEditor(page);
  await cutOff(page);
  await type(page, " A");
  await expect(notice(page)).toContainText(KEPT);
  // A closed tab's draft, written on the version this page is just about to save.
  await page.evaluate(() => {
    const own = Object.keys(localStorage).find((key) => key.startsWith("quiltor.draft.v2:local:"));
    if (!own) throw new Error("no draft to copy");
    const draft = JSON.parse(localStorage.getItem(own) ?? "{}");
    draft.value.chapters[0].body = "Eins entwurf";
    draft.baseRevision = 2;
    delete draft.saves;
    localStorage.setItem(own.replace(/[^:]+$/, "zu"), JSON.stringify(draft));
  });
  await reconnect(page);
  await retryButton(page).click();
  await expect.poll(() => stored(page, world.id)).toBe("Eins A");
  await offerShown(page);

  return world;
}

test("Own save out while a takeover is answered, then lost: compared after the reload (F-427-7)", async ({
  page,
}) => {
  const world = await offeredOnOwnVersion(page);
  const puts: string[] = [];
  let answerTakeover: () => void = () => undefined;
  const takeoverAnswered = new Promise<void>((resolve) => {
    answerTakeover = resolve;
  });
  let loseOwn: () => void = () => undefined;
  const ownLost = new Promise<void>((resolve) => {
    loseOwn = resolve;
  });
  await page.route("**/api/manuscript?*", async (route) => {
    const request = route.request();
    if (request.method() !== "PUT") return route.fallback();
    const body = JSON.parse(request.postData() ?? "{}").payload.chapters[0].body as string;
    puts.push(`${request.headers()["if-match"]} ${body}`);
    if (puts.length > 1) {
      await ownLost;
      return route.abort("connectionreset");
    }
    const response = await route.fetch();
    await takeoverAnswered;
    return route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Entwurf übernehmen" }).click();
  await expect.poll(() => stored(page, world.id)).toBe("Eins entwurf");
  // Past the dialog, as the assistant might change the page.
  await editor(page).evaluate((element) => (element as HTMLElement).focus());
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" neu");
  await expect.poll(() => puts).toEqual(['"2" Eins entwurf', '"2" Eins A neu']);
  answerTakeover();
  await expect(page.getByRole("heading", { name: "Konflikt vergleichen" })).toBeVisible();
  loseOwn();
  await expect.poll(() => drafts(page)).toEqual(["Eins A neu"]);

  await page.unroute("**/api/manuscript?*");
  await page.reload();
  await offerShown(page);
  await page.getByRole("button", { name: "Entwurf übernehmen" }).click();
  await expect(page.getByRole("heading", { name: "Konflikt vergleichen" })).toBeVisible();
  expect(await stored(page, world.id)).toBe("Eins entwurf");
  await page.getByRole("button", { name: "Gespeicherte Fassung laden" }).click();
  const compared = page.getByRole("dialog", { name: "Ungespeicherten Entwurf retten" });
  await expect(compared).toContainText("Eins entwurf");
  await expect(compared).toContainText("Eins A neu");
  expect(await drafts(page)).toEqual(["Eins A neu"]);
});

test("Undo does not reach the page behind a draft being taken over", async ({ page }) => {
  const world = await offeredOnOwnVersion(page);
  let answer: () => void = () => undefined;
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  let puts = 0;
  await page.route("**/api/manuscript?*", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    puts += 1;
    const response = await route.fetch();
    await answered;
    return route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Entwurf übernehmen" }).click();
  await expect.poll(() => stored(page, world.id)).toBe("Eins entwurf");
  await page.keyboard.press("ControlOrMeta+z");
  await page.keyboard.press("Control+k");
  // Longer than the page waits before it saves an edit.
  await page.waitForTimeout(1200);
  await offerShown(page);
  await expect(page.getByRole("dialog")).toHaveCount(1);
  expect(puts).toBe(1);
  answer();
  await expect(offer(page)).toHaveCount(0);
  await expect(editor(page)).toHaveText("Eins entwurf");
});

test("A takeover unanswered for 30 s can be given up; its late answer changes nothing on the page", async ({
  page,
}) => {
  await page.clock.install();
  const world = await openEditor(page);
  await cutOff(page);
  await type(page, " entwurf");
  await expect(notice(page)).toContainText(KEPT);
  await page.reload();
  await reconnect(page);
  await offerShown(page);
  let answer: () => void = () => undefined;
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  let puts = 0;
  await page.route("**/api/manuscript?*", async (route) => {
    if (route.request().method() !== "PUT") return route.fallback();
    puts += 1;
    const response = await route.fetch();
    if (puts === 1) await answered;
    return route.fulfill({ response });
  });
  await page.getByRole("button", { name: "Entwurf übernehmen" }).click();
  await expect.poll(() => stored(page, world.id)).toBe("Eins entwurf");
  await expect(page.getByRole("button", { name: "Dialog schließen" })).toBeDisabled();
  await page.clock.fastForward("00:31");
  await expect(page.getByRole("dialog")).toContainText("Quiltor antwortet nicht.");
  await page.getByRole("button", { name: "Dialog schließen" }).click();
  await expect(offer(page)).toHaveCount(0);
  answer();
  await expect(notice(page)).toContainText("Quiltor hat deinen Entwurf inzwischen gespeichert.");
  await expect(editor(page)).toHaveText("Eins");
  expect(await drafts(page)).toEqual(["Eins entwurf"]);
  // What is typed now goes on a line of its own and meets the draft on the server.
  const refused = page.waitForResponse((r) => r.request().method() === "PUT");
  await type(page, " neu");
  await page.clock.fastForward(1_000);
  expect((await refused).status()).toBe(409);
  expect(await stored(page, world.id)).toBe("Eins entwurf");
});

test("Typed without a connection: saved on its own once there is one again", async ({ page }) => {
  await page.clock.install();
  const world = await openEditor(page);
  await cutOff(page);
  await type(page, " von selbst");
  await expect(notice(page)).toContainText(KEPT);
  await reconnect(page);
  await page.clock.fastForward("00:06");
  await expect.poll(() => stored(page, world.id)).toBe("Eins von selbst");
  await expect(notice(page)).toHaveCount(0);
  await expect(retryButton(page)).toHaveCount(0);
});

/** A command about the world, as another device sends it. */
async function elsewhere(page: Page, command: string, id: string) {
  const answer = await page.request.post(`/api/worlds/${command}`, { data: { id } });
  expect(answer.ok(), await answer.text()).toBe(true);
}
/** Types and waits for the server to refuse the save because the world is missing. */
async function typeIntoMissingWorld(page: Page, text: string) {
  const refused = page.waitForResponse((r) => r.request().method() === "PUT");
  await type(page, text);
  expect((await refused).status()).toBe(404);
}

test("The world is deleted for good on another device: what is typed is kept at once (T-528)", async ({
  page,
}) => {
  const world = await openEditor(page);
  await elsewhere(page, "delete", world.id);
  await elsewhere(page, "purge", world.id);
  await typeIntoMissingWorld(page, " noch da");
  // With the page still open and shown: a browser that crashes now loses nothing.
  await expect.poll(() => drafts(page)).toEqual(["Eins noch da"]);
  await typeIntoMissingWorld(page, " und mehr");
  await expect.poll(() => drafts(page)).toEqual(["Eins noch da und mehr"]);
});

/**
 * The trash and the way back each move the world's version on, so the server takes the text only
 * after the author has compared: their own version is kept here.
 */
async function keepMineAfterComparing(page: Page, text: string) {
  await page.getByRole("button", { name: "Gespeicherte Fassung laden" }).click();
  const compared = page.getByRole("dialog", { name: "Ungespeicherten Entwurf retten" });
  await expect(compared).toContainText(text);
  // Deciding is possible only once both versions are safe as a file.
  const downloaded = page.waitForEvent("download");
  await compared.getByRole("button", { name: "Beide Fassungen als JSON herunterladen" }).click();
  await downloaded;
  await compared.getByRole("button", { name: "Meinen Entwurf als neue Fassung speichern" }).click();
  await expect(compared).toHaveCount(0);
  await expect(editor(page)).toHaveText(text);
}

test("The world is in the trash: kept at once, offered after restoring it (T-528)", async ({
  page,
}) => {
  const world = await openEditor(page);
  await elsewhere(page, "delete", world.id);
  await typeIntoMissingWorld(page, " im Papierkorb");
  await expect.poll(() => drafts(page)).toEqual(["Eins im Papierkorb"]);
  await page.goto("about:blank");
  await elsewhere(page, "restore", world.id);
  await page.goto(`/?world=${world.id}`);
  await offerShown(page);
  await page.getByRole("button", { name: "Entwurf übernehmen" }).click();
  await keepMineAfterComparing(page, "Eins im Papierkorb");
  await expect.poll(() => stored(page, world.id)).toBe("Eins im Papierkorb");
  await expect.poll(() => drafts(page)).toEqual([]);
});

test("The world comes back from the trash while the page is open: compared, saved, no draft left (T-528)", async ({
  page,
}) => {
  const world = await openEditor(page);
  await elsewhere(page, "delete", world.id);
  await typeIntoMissingWorld(page, " weg");
  await expect.poll(() => drafts(page)).toEqual(["Eins weg"]);
  await elsewhere(page, "restore", world.id);
  await type(page, " und zurück");
  await page.getByRole("button", { name: "Entwurf retten" }).click();
  await keepMineAfterComparing(page, "Eins weg und zurück");
  await expect.poll(() => stored(page, world.id)).toBe("Eins weg und zurück");
  await expect.poll(() => drafts(page)).toEqual([]);
  await page.reload();
  await expect(editor(page)).toHaveText("Eins weg und zurück");
  await expect(offer(page)).toHaveCount(0);
});

/** Opens a preview of the example world, which another tab's visit removes as expired. */
async function openVanishedPreview(page: Page) {
  await page.goto("/");
  const opened = page.waitForResponse((r) => r.url().endsWith("open-example") && r.ok());
  await page.getByRole("button", { name: "Hilfe", exact: true }).click();
  await page.getByRole("menuitem", { name: "Beispielwelt öffnen" }).click();
  const { id } = (await (await opened).json()).world as { id: string };
  registerTestWorld(page, id);
  await expect(editor(page)).toBeVisible();
  await elsewhere(page, "discard-preview", id);
}

test("A preview that is gone: what is typed is kept at once (T-528)", async ({ page }) => {
  await openVanishedPreview(page);
  await typeIntoMissingWorld(page, " Mein Satz.");
  await expect(page.getByText("Diese Vorschau ist abgelaufen.")).toBeVisible();
  await expect.poll(async () => (await drafts(page)).join()).toContain("Mein Satz.");
});

test("A preview that is gone and was not changed leaves no draft (T-528)", async ({ page }) => {
  await openVanishedPreview(page);
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Hilfe", exact: true })).toBeVisible();
  expect(await drafts(page)).toEqual([]);
});

test("Storage full: says so, makes room in the list, keeps the draft then", async ({ page }) => {
  await openEditor(page);
  await page.evaluate(() => {
    const old = {
      family: "manuscript",
      savedAt: Date.now() - 60_000,
      value: { chapters: [{ id: "c", title: "Alt", body: "x".repeat(1_000_000), note: "" }] },
    };
    localStorage.setItem("quiltor.draft.v2:local:andere-welt:manuscript:alt", JSON.stringify(old));
    for (let size = 4_000_000; size >= 1; size = Math.floor(size / 2))
      try {
        for (let i = 0; i < 10; i += 1) localStorage.setItem(`voll-${size}-${i}`, "x".repeat(size));
      } catch {
        // Full at this size; go on with half of it.
      }
  });
  await cutOff(page);
  await type(page, " passt nicht");
  await expect(notice(page)).toContainText(
    "Deine letzten Änderungen passen nicht mehr als Entwurf in diesen Browser. Lass dieses Fenster offen, sonst können sie verloren gehen. Ältere Entwürfe belegen Platz.",
  );
  await notice(page).getByRole("button", { name: "Entwürfe ansehen" }).click();
  const list = page.getByRole("dialog", { name: "Entwürfe in diesem Browser" });
  await expect(list).toContainText("Manuskript in einer unbekannten Welt, ");
  await list.getByRole("button", { name: /^Entwurf löschen/ }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Entwurf löschen", exact: true })
    .click();
  await expect(list).toContainText(
    "Deine letzten Änderungen liegen jetzt als Entwurf in diesem Browser.",
  );
  await list.getByRole("button", { name: "Dialog schließen" }).click();
  expect(await drafts(page)).toEqual(["Eins passt nicht"]);
  await page.reload();
  await reconnect(page);
  await adopt(page, "Eins passt nicht");
});

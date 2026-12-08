import { type Browser, expect, type Page, request, test } from "@playwright/test";

// T-427: unsaved work of a signed-in author is kept on this device, offered again and taken over.
// The local twin is tests/e2e/draft-on-this-device.spec.ts.

const ISSUER = `http://127.0.0.1:${Number(process.env.QUILTOR_OIDC_E2E_ISSUER_PORT || 8036)}`;
// oidc_stack.py gives access tokens two seconds; past that a request has to refresh.
const ACCESS_TOKEN_EXPIRED_MS = 3_000;
const KEPT =
  "Keine Verbindung zu Quiltor. Deine letzten Änderungen liegen als Entwurf in diesem Browser.";
const LOGGED_OUT_UNSAVED = "Du bist abgemeldet, aber dein letzter Text ist noch nicht gespeichert.";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.waitForURL((url) => !url.pathname.startsWith("/auth/") && url.pathname !== "/login");
}
async function openNewWorld(page: Page, title: string): Promise<string> {
  await signIn(page);
  const created = await page.request.post("/api/worlds/create", {
    data: { title, backupUrl: "" },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { world } = (await created.json()) as { world: { id: string } };
  await page.goto(`/?world=${world.id}`);
  await expect(page.getByLabel("Kapiteltext")).toBeVisible();
  return world.id;
}
async function type(page: Page, text: string) {
  await page.getByLabel("Kapiteltext").click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(text);
}
const stored = async (page: Page, worldId: string) =>
  (await page.request.get(`/api/manuscript?world=${worldId}`)).text();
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
const draftKeys = (page: Page) =>
  page.evaluate(() =>
    Object.keys(localStorage).filter(
      (key) => key.startsWith("quiltor.draft.") && !key.includes(":index:"),
    ),
  );
const draftTexts = (page: Page) =>
  page.evaluate(() =>
    Object.keys(localStorage)
      .filter((key) => key.startsWith("quiltor.draft.v2:user:"))
      .map((key) => JSON.parse(localStorage.getItem(key) ?? "{}").value.chapters[0].body as string),
  );
async function cutOff(page: Page) {
  await page.route("**/api/manuscript?*", (route) =>
    route.request().method() === "PUT" ? route.abort("connectionreset") : route.fallback(),
  );
}
async function signOut(page: Page) {
  await page.getByRole("button", { name: "Mehr", exact: true }).click();
  await page.getByRole("menuitem", { name: "Abmelden" }).click();
}
async function endSessions() {
  const issuer = await request.newContext();
  expect((await issuer.post(`${ISSUER}/test/end-sessions`)).status()).toBe(204);
  await issuer.dispose();
  await new Promise((done) => setTimeout(done, ACCESS_TOKEN_EXPIRED_MS));
}
async function anotherDeviceWrites(browser: Browser, worldId: string, text: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page);
  await page.goto(`/?world=${worldId}`);
  await expect(page.getByLabel("Kapiteltext")).toBeVisible();
  await type(page, text);
  await expect.poll(() => stored(page, worldId)).toContain(text);
  await context.close();
}

test.describe("leaving on purpose", () => {
  test.beforeEach(({ page }) => {
    page.on("dialog", (dialog) => void dialog.accept());
  });

  test("typed offline, reloaded: offered, taken over, saved, nothing left", async ({
    page,
    context,
  }) => {
    const worldId = await openNewWorld(page, "Offline getippt");
    await context.setOffline(true);
    await type(page, "Der Morgen lag still über dem Hafen.");
    await expect(page.locator(".app-notice")).toContainText(KEPT);
    await signOut(page);
    await expect(page.locator(".app-notice")).toContainText(
      "Ein Entwurf bleibt in diesem Browser, bis du dich abmelden konntest.",
    );
    expect(await draftKeys(page)).toEqual([
      expect.stringMatching(/^quiltor\.draft\.v2:user:e2e-author:/),
    ]);
    // The server stays out of reach until the reload: once the browser is online again, the
    // page would save the text on its own before (T-427-3).
    await cutOff(page);
    await context.setOffline(false);
    await page.reload();
    await page.unroute("**/api/manuscript?*");
    await offerShown(page);
    await page.getByRole("button", { name: "Entwurf übernehmen" }).click();
    await expect(page.getByLabel("Kapiteltext")).toContainText("Der Morgen lag still");
    await expect.poll(() => stored(page, worldId)).toContain("Der Morgen lag still");
    expect(await draftKeys(page)).toEqual([]);
  });

  test("a draft whose offer was only closed survives the next save and is offered again", async ({
    page,
    context,
  }) => {
    const worldId = await openNewWorld(page, "Angebot geschlossen");
    await context.setOffline(true);
    await type(page, "Entwurf.");
    await expect(page.locator(".app-notice")).toContainText(KEPT);
    // The server stays out of reach until the reload: once the browser is online again, the
    // page would save the text on its own before (T-427-3).
    await cutOff(page);
    await context.setOffline(false);
    await page.reload();
    await page.unroute("**/api/manuscript?*");
    await offerShown(page);
    await page.keyboard.press("Escape");
    await expect(offer(page)).toHaveCount(0);
    await type(page, "Neues.");
    await expect.poll(() => stored(page, worldId)).toContain("Neues.");
    await page.reload();
    await offerShown(page);
    expect(await draftTexts(page)).toEqual(["Entwurf."]);
  });

  test("a refused decision about a conflict asks again and overwrites nothing (C)", async ({
    page,
    browser,
  }) => {
    test.slow();
    const worldId = await openNewWorld(page, "Entscheidung abgelehnt");
    await endSessions();
    await type(page, "Meins.");
    await expect(page.getByRole("button", { name: "In neuem Tab anmelden" })).toBeVisible();
    await anotherDeviceWrites(browser, worldId, "Fremdes.");
    await signIn(page);
    await page.goto(`/?world=${worldId}`);
    await page.getByRole("button", { name: "Entwurf übernehmen" }).click();
    await page.getByRole("button", { name: "Gespeicherte Fassung laden" }).click();
    await page.getByRole("button", { name: "Beide Fassungen als JSON herunterladen" }).click();
    const keep = page.getByRole("button", { name: "Meinen Entwurf als neue Fassung speichern" });
    await expect(keep).toBeEnabled();
    await endSessions();
    const refused = page.waitForResponse((response) => response.request().method() === "PUT");
    await keep.click();
    expect((await refused).status()).toBe(401);
    await signIn(page);
    await page.goto(`/?world=${worldId}`);
    await page.getByRole("button", { name: "Entwurf übernehmen" }).click();
    await expect(page.getByRole("heading", { name: "Konflikt vergleichen" })).toBeVisible();
    expect(await stored(page, worldId)).toContain("Fremdes.");
    expect(await stored(page, worldId)).not.toContain("Meins.");
    expect(await draftTexts(page)).toEqual(["Meins."]);
  });
});

test("after a declined question on leaving, what is typed goes into the draft only (D-359)", async ({
  page,
}) => {
  page.on("dialog", (dialog) => void dialog.dismiss());
  const worldId = await openNewWorld(page, "Verlassen abgelehnt");
  let answer: () => void = () => undefined;
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  let ended = false;
  await page.route("**/logout", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const sent = await fetch(route.request().url(), {
      method: "POST",
      headers: await route.request().allHeaders(),
    });
    const body = await sent.text();
    ended = true;
    await answered;
    return route.fulfill({ status: sent.status, contentType: "application/json", body });
  });
  await signOut(page);
  await expect.poll(() => ended).toBe(true);
  await type(page, "Ein letzter Satz.");
  answer();
  await expect(page.getByText(LOGGED_OUT_UNSAVED)).toBeVisible();

  const asked = page.waitForEvent("dialog");
  await signOut(page);
  await asked;
  expect(page.url()).toContain(worldId);
  const puts: string[] = [];
  page.on("request", (sent) => {
    if (sent.method() === "PUT") puts.push(sent.url());
  });
  await type(page, " Und noch einer.");
  await expect.poll(() => draftTexts(page)).toEqual(["Ein letzter Satz. Und noch einer."]);
  expect(puts).toEqual([]);
});

test.describe("T-427-3", () => {
  test.beforeEach(({ page }) => {
    page.on("dialog", (dialog) => void dialog.accept());
  });

  test("typed offline, back online: saved on its own, with no draft left", async ({
    page,
    context,
  }) => {
    await page.clock.install();
    const worldId = await openNewWorld(page, "Von selbst gespeichert");
    await context.setOffline(true);
    await type(page, "Der Hafen lag still.");
    await expect(page.locator(".app-notice")).toContainText(KEPT);
    await context.setOffline(false);
    await page.clock.fastForward("00:06");
    await expect.poll(() => stored(page, worldId)).toContain("Der Hafen lag still.");
    await expect.poll(() => draftKeys(page)).toEqual([]);
  });

  test("a takeover unanswered for 30 s is given up; its late answer changes nothing on the page", async ({
    page,
    context,
  }) => {
    await page.clock.install();
    const worldId = await openNewWorld(page, "Spaete Antwort");
    await context.setOffline(true);
    await type(page, "Entwurf.");
    await expect(page.locator(".app-notice")).toContainText(KEPT);
    await cutOff(page);
    await context.setOffline(false);
    await page.reload();
    await page.unroute("**/api/manuscript?*");
    await offerShown(page);
    let answer: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await page.route("**/api/manuscript?*", async (route) => {
      if (route.request().method() !== "PUT") return route.fallback();
      const response = await route.fetch();
      await answered;
      return route.fulfill({ response });
    });
    await page.getByRole("button", { name: "Entwurf übernehmen" }).click();
    await expect.poll(() => stored(page, worldId)).toContain("Entwurf.");
    await page.clock.fastForward("00:31");
    await page.getByRole("button", { name: "Dialog schließen" }).click();
    await expect(offer(page)).toHaveCount(0);
    answer();
    await expect(page.locator(".app-notice")).toContainText(
      "Quiltor hat deinen Entwurf inzwischen gespeichert.",
    );
    await expect(page.getByLabel("Kapiteltext")).not.toContainText("Entwurf.");
    expect(await draftTexts(page)).toEqual(["Entwurf."]);
  });
});

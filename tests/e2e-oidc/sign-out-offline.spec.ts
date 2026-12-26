import { expect, type Page, request, test } from "@playwright/test";

// T-425: signing out without a connection. The session ends at the server first; until then the
// editor, saving and what this device keeps for the account must stay as they are.

const LOGOUT_FAILED =
  "Abmelden hat nicht geklappt, du bist vermutlich noch angemeldet. Prüfe deine Verbindung und versuche es erneut.";
const LOGGED_OUT_UNSAVED =
  "Du bist abgemeldet, aber dein letzter Text ist noch nicht gespeichert. Rette deinen Entwurf oder melde dich in einem neuen Tab an.";
const ISSUER = `http://127.0.0.1:${Number(process.env.QUILTOR_OIDC_E2E_ISSUER_PORT || 8036)}`;
const DRAFT_KEY = "quiltor.draft.v1:e2e-author:andere-welt:manuscript";

async function signOutsAtTheIssuer() {
  const issuer = await request.newContext();
  const answer = await issuer.get(`${ISSUER}/test/sign-outs`);
  const signOuts = (await answer.json()) as {
    ended: string[];
    refused: number;
    asked: number;
  };
  await issuer.dispose();
  return signOuts;
}

async function openNewWorld(page: Page, title: string): Promise<string> {
  await page.goto("/login");
  await page.waitForURL((url) => !url.pathname.startsWith("/auth/"));
  const created = await page.request.post("/api/worlds/create", {
    data: { title, backupUrl: "" },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const { world } = (await created.json()) as { world: { id: string } };
  await page.goto(`/?world=${world.id}`);
  await expect(page.getByLabel("Kapiteltext")).toBeVisible();
  // A draft and an assistant history of another world of the same account.
  await page.evaluate((draftKey) => {
    localStorage.setItem(draftKey, JSON.stringify({ family: "manuscript", savedAt: 1, value: {} }));
    localStorage.setItem("quiltor.draft.v1:index:e2e-author", JSON.stringify([draftKey]));
    const history = "quiltor-assistant.v2:e2e-author:andere-welt";
    localStorage.setItem(history, "[]");
    localStorage.setItem("quiltor-assistant.v2:index:e2e-author", JSON.stringify([history]));
  }, DRAFT_KEY);
  return world.id;
}

const kept = (page: Page) =>
  page.evaluate(
    () =>
      Object.keys(localStorage).filter((key) => /^quiltor(\.draft|-assistant)\.v\d:/.test(key))
        .length,
  );

async function signOut(page: Page) {
  await page.getByRole("button", { name: "Mehr", exact: true }).click();
  await page.getByRole("menuitem", { name: "Abmelden" }).click();
}

test("signing out offline keeps the editor and the account's drafts, and works later", async ({
  page,
  context,
}) => {
  const worldId = await openNewWorld(page, "Abmelden ohne Netz");
  await context.setOffline(true);
  await signOut(page);
  await expect(page.getByText(LOGOUT_FAILED)).toBeVisible();
  expect(await kept(page)).toBe(4);

  // The editor is still bound: the first words typed afterwards are saved.
  await context.setOffline(false);
  await page.getByLabel("Kapiteltext").click();
  await page.keyboard.type("Der Morgen lag still über dem Hafen.");
  await expect
    .poll(async () => (await page.request.get(`/api/manuscript?world=${worldId}`)).text())
    .toContain("Der Morgen lag still über dem Hafen.");

  await signOut(page);
  await expect.poll(() => kept(page).catch(() => -1)).toBe(0);
});

test("a lost answer to signing out is asked for again and ends the provider's session too", async ({
  page,
}) => {
  await openNewWorld(page, "Antwort verloren");
  const before = await signOutsAtTheIssuer();
  let requests = 0;
  await page.route("**/logout", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    requests += 1;
    if (requests > 1) return route.continue();
    // The server ends the session; its answer never arrives, and neither does its Set-Cookie.
    // Not route.fetch(), which would put that cookie into the browser.
    const sent = await fetch(route.request().url(), {
      method: "POST",
      headers: await route.request().allHeaders(),
    });
    expect(sent.status).toBe(200);
    return route.abort("connectionreset");
  });
  await signOut(page);
  await expect.poll(() => requests).toBe(2);
  await expect.poll(() => kept(page).catch(() => -1)).toBe(0);
  await expect
    .poll(async () => (await signOutsAtTheIssuer()).ended.length)
    .toBe(before.ended.length + 1);
  const after = await signOutsAtTheIssuer();
  expect(after.ended.at(-1)).toBe("e2e-author");
  expect(after.refused).toBe(before.refused);
});

test("text typed while signing out stays, and a second click ends the provider's session", async ({
  page,
}) => {
  // Leaving with unsaved text asks first; this test leaves on purpose.
  page.on("dialog", (dialog) => void dialog.accept());
  const worldId = await openNewWorld(page, "Beim Abmelden getippt");
  const before = await signOutsAtTheIssuer();
  let answer: () => void = () => undefined;
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  let ended = false;
  let requests = 0;
  await page.route("**/logout", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    requests += 1;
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
  await page.getByLabel("Kapiteltext").click();
  await page.keyboard.type("Ein letzter Satz.");
  answer();

  await expect(page.getByText(LOGGED_OUT_UNSAVED)).toBeVisible();
  await expect(page.getByRole("button", { name: "In neuem Tab anmelden" })).toBeVisible();
  await expect(page.getByLabel("Kapiteltext")).toContainText("Ein letzter Satz.");
  expect((await signOutsAtTheIssuer()).ended.length).toBe(before.ended.length);

  await signOut(page);
  await expect
    .poll(async () => (await signOutsAtTheIssuer()).ended.length)
    .toBe(before.ended.length + 1);
  expect(requests).toBe(1);

  // Only the unsaved draft and its index are left, and the same account is offered it.
  await page.waitForURL((url) => !url.searchParams.has("world"));
  expect(await kept(page)).toBe(2);
  await page.goto("/login");
  await page.waitForURL((url) => !url.pathname.startsWith("/auth/"));
  await page.goto(`/?world=${worldId}`);
  await expect(
    page.getByRole("heading", { name: "Ungespeicherter Entwurf gefunden: Manuskript" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Entwurf übernehmen" }).click();
  await expect(page.getByLabel("Kapiteltext")).toContainText("Ein letzter Satz.");
});

test("signing out after the session expired reaches the provider, which asks first", async ({
  page,
  context,
}) => {
  await openNewWorld(page, "Abgelaufen abmelden");
  const before = await signOutsAtTheIssuer();
  // The session is gone at Quiltor; the cookie is all the browser had of it.
  await context.clearCookies();
  await signOut(page);
  await expect.poll(async () => (await signOutsAtTheIssuer()).asked).toBe(before.asked + 1);
  await expect(page.getByText("Do you want to sign out?")).toBeVisible();
  expect((await signOutsAtTheIssuer()).refused).toBe(before.refused);
});

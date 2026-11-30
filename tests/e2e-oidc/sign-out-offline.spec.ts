import { expect, type Page, test } from "@playwright/test";

// T-425: signing out without a connection. The session ends at the server first; until then the
// editor, saving and what this device keeps for the account must stay as they are.

const LOGOUT_FAILED =
  "Abmelden hat nicht geklappt, du bist vermutlich noch angemeldet. Prüfe deine Verbindung und versuche es erneut.";
const DRAFT_KEY = "quiltor.draft.v1:e2e-author:andere-welt:manuscript";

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

test("a lost answer to signing out is asked for again and leaves nothing on the device", async ({
  page,
}) => {
  await openNewWorld(page, "Antwort verloren");
  let requests = 0;
  await page.route("**/logout", async (route) => {
    requests += 1;
    if (requests > 1) return route.continue();
    // The server ends the session; only its answer never arrives.
    await route.fetch();
    return route.abort("connectionreset");
  });
  await signOut(page);
  await expect.poll(() => requests).toBe(2);
  await expect.poll(() => kept(page).catch(() => -1)).toBe(0);
});

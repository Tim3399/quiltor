import { readFileSync } from "node:fs";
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

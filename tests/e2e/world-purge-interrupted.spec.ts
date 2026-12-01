import type { Page } from "@playwright/test";
import { expect, test } from "./support/world-fixture";

/*
 * A permanent removal that stopped halfway (T-435): the trash row says so, and the answer that
 * takes it back says so once. The server's side (what stays whole at every stop, the one answer)
 * is tested against real processes in the Python suite; here the page is given those answers.
 */

const TRASHED = {
  id: "a".repeat(32),
  title: "Der Hafen",
  backupUrl: "",
  updated: "2026-12-01T10:00:00",
  deletedAt: "2026-12-01T09:00:00+01:00",
};

async function serveTrash(page: Page, options: { purgeStarted: boolean }) {
  let restored = false;
  await page.route("**/api/worlds", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const { deletedAt: _deletedAt, ...alive } = TRASHED;
    return route.fulfill({ json: { ok: true, worlds: restored ? [alive] : [] } });
  });
  await page.route("**/api/worlds/trash", (route) =>
    route.fulfill({
      json: {
        ok: true,
        worlds: restored
          ? []
          : [{ ...TRASHED, ...(options.purgeStarted ? { purgeStarted: true } : {}) }],
      },
    }),
  );
  await page.route("**/api/worlds/restore", (route) => {
    restored = true;
    return route.fulfill({
      json: { ok: true, ...(options.purgeStarted ? { purgeInterrupted: true } : {}) },
    });
  });
}

const LANGUAGES = [
  {
    language: "de",
    trash: "Papierkorb",
    interrupted: "Löschen wurde abgebrochen",
    restore: "Wiederherstellen",
    notice:
      "Die Welt ist wieder da. Das endgültige Löschen war schon begonnen: Der Text ist vollständig, ältere Versionen und Sicherungen können fehlen.",
  },
  {
    language: "en",
    trash: "Trash",
    interrupted: "Deletion was interrupted",
    restore: "Restore",
    notice:
      "The world is back. Permanent deletion had already begun: the text is complete, but older versions and backups may be missing.",
  },
];

for (const wording of LANGUAGES) {
  test.describe(`a removal that stopped halfway (${wording.language})`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript(
        (language) => localStorage.setItem("quiltor-interface-language", language),
        wording.language,
      );
    });

    test("the row says it, and restoring says it once", async ({ page }) => {
      await serveTrash(page, { purgeStarted: true });
      await page.goto("/");
      await page.getByRole("button", { name: wording.trash, exact: true }).click();
      const row = page.getByRole("dialog").locator("li").filter({ hasText: TRASHED.title });
      await expect(row).toContainText(wording.interrupted);
      await row.getByRole("button", { name: wording.restore, exact: true }).click();
      await expect(page.getByRole("status").filter({ hasText: wording.notice })).toBeVisible();
    });

    test("a world that was only in the trash carries neither", async ({ page }) => {
      await serveTrash(page, { purgeStarted: false });
      await page.goto("/");
      await page.getByRole("button", { name: wording.trash, exact: true }).click();
      const row = page.getByRole("dialog").locator("li").filter({ hasText: TRASHED.title });
      await expect(row).toBeVisible();
      await expect(row).not.toContainText(wording.interrupted);
      await row.getByRole("button", { name: wording.restore, exact: true }).click();
      await expect(page.getByText(wording.notice)).toHaveCount(0);
    });
  });
}

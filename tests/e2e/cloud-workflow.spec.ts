import AxeBuilder from "@axe-core/playwright";
import { encodeManuscriptV1 } from "../../packages/client/src/platform/contracts/v1/manuscript";
import { encodeStoryWorldV1 } from "../../packages/client/src/platform/contracts/v1/storyWorld";
import { encodeStoryboardsV1 } from "../../packages/client/src/platform/contracts/v1/storyboards";
import { createTestWorld, expect, test } from "./support/world-fixture";

// Opening a world is the catalog, then the world, then its three documents, one answer after
// the other from a server that may be busy (T-469: the catalog alone took 2.7 s in a trace, and
// the sync tab's own request 2.3 s). The tests wait for the state they need, the writing view or
// the tab's answer; this is only how long a real answer from a loaded server may take, where an
// ordinary assertion allows 5 s.
const REAL_ANSWER = { timeout: 20_000 };

test("Unconfigured cloud leaves the actual local writing workflow available", async ({ page }) => {
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, `Ohne Cloud ${crypto.randomUUID()}`);
  await page.goto(`/?world=${world.id}`);
  await expect(page.getByRole("toolbar", { name: "Manuskript", exact: true })).toBeVisible(
    REAL_ANSWER,
  );
  await page.getByRole("button", { name: "Mehr", exact: true }).click();
  await page.getByRole("menuitem", { name: "Versionen & Sicherungen", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Versionen & Sicherungen", exact: true });
  await dialog.getByRole("tab", { name: "Mit anderen Geräten abgleichen", exact: true }).click();
  await expect(dialog).toContainText("Keine Cloud eingerichtet", REAL_ANSWER);
  await expect(dialog).toContainText("ohne Cloud nutzbar");
  await expect(
    dialog.getByRole("button", { name: "Jetzt synchronisieren", exact: true }),
  ).toHaveCount(0);
  await dialog.getByRole("button", { name: "Dialog schließen", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("toolbar", { name: "Manuskript", exact: true })).toBeVisible();
});

for (const theme of ["light", "dark"] as const) {
  test(`Cloud conflict inspection and error recovery in ${theme} mode`, async ({
    page,
  }, testInfo) => {
    // Remote transport is stubbed for deterministic UI states. Independent Python tests
    // exercise real HTTP synchronization against separate local roots and the cloud server.
    // world: reads no world content, an empty world is enough.
    const world = await createTestWorld(page, `Cloud-Vergleich ${crypto.randomUUID()}`);
    const local = {
      chapters: [
        {
          id: "anfang",
          title: "Anfang",
          body: "Meine lokale Fassung bleibt erhalten.",
          note: "Meine Notiz.",
        },
      ],
    };
    const saved = await page.request.put(`/api/manuscript?world=${world.id}`, {
      headers: { "If-Match": '"0"' },
      data: encodeManuscriptV1(local, 0),
    });
    expect(saved.ok(), await saved.text()).toBeTruthy();
    const baseline = await (await page.request.get(`/api/manuscript?world=${world.id}`)).json();
    const status = {
      ok: true,
      configured: true,
      endpoint: "https://cloud.example.test",
      mode: "manual",
      state: "conflict",
      localFingerprint: "a".repeat(64),
      baseGeneration: 1,
      remote: { generation: 2, snapshotId: "b".repeat(64) },
      lastSyncedAt: "2026-09-19T09:00:00Z",
      account: {
        accountId: "konto",
        access: "read-write",
        usedBytes: 1048576,
        limitBytes: 2097152,
        deleteAfter: null,
      },
    };
    await page.route("**/api/backup/login?*", (route) =>
      route.fulfill({
        json: {
          ok: true,
          configured: true,
          endpoint: status.endpoint,
          signedIn: true,
        },
      }),
    );
    await page.route("**/api/sync?*", (route) => route.fulfill({ json: status }));
    // The tab asks for the target before it shows its buttons; a real answer from a loaded
    // server kept the "Lokale Fassung übernehmen" button away for more than 5 s (T-469). The
    // remote side is stubbed here anyway, so the target is the stubbed endpoint.
    await page.route("**/api/sync/target?*", (route) =>
      route.fulfill({
        json: {
          ok: true,
          backupUrl: status.endpoint,
          source: "world",
          worldUrl: status.endpoint,
          operatorUrl: "",
        },
      }),
    );
    await page.route("**/api/sync/preview?*", (route) =>
      route.fulfill({
        json: {
          ok: true,
          generation: 2,
          snapshotId: status.remote.snapshotId,
          documents: {
            manuscript: encodeManuscriptV1(
              {
                chapters: [],
                trash: [
                  {
                    chapter: {
                      id: "anfang",
                      title: "Anfang",
                      body: "Die andere Fassung liegt im Papierkorb.",
                      note: "",
                    },
                    deletedAt: "2026-09-19T09:01:00Z",
                    originalFolderPath: [],
                    treeItem: {
                      id: "baum-anfang",
                      kind: "chapter",
                      chapterId: "anfang",
                      position: 0,
                    },
                  },
                ],
              },
              1,
            ),
            figures: encodeStoryWorldV1({ nodes: [], edges: [] }, 0),
            storyboards: encodeStoryboardsV1(
              {
                boards: [{ id: "haupttafel", title: "Haupthandlung" }],
                nodes: [],
                edges: [],
              },
              0,
            ),
          },
        },
      }),
    );
    let submitted: unknown = null;
    await page.route("**/api/sync", (route) => {
      submitted = route.request().postDataJSON();
      return route.fulfill({
        status: 507,
        json: { ok: false, error: { code: "cloud.quota_exceeded", params: {}, retryable: false } },
      });
    });
    await page.goto(`/?world=${world.id}`);
    // The writing view, not the selection: the page shows the opening state until it is there.
    await expect(page.getByLabel("Kapiteltext")).toContainText(local.chapters[0].body, REAL_ANSWER);
    const currentTheme = await page.locator("html").getAttribute("data-theme");
    if (currentTheme !== theme) {
      await page.getByRole("button", { name: "Mehr", exact: true }).click();
      await page
        .getByRole("menuitem", { name: theme === "dark" ? "Dunkel" : "Hell", exact: true })
        .click();
    }
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.getByRole("button", { name: "Mehr", exact: true }).click();
    await page.getByRole("menuitem", { name: "Versionen & Sicherungen", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Versionen & Sicherungen", exact: true });
    await dialog.getByRole("tab", { name: "Mit anderen Geräten abgleichen", exact: true }).click();
    const choose = dialog.getByRole("button", { name: "Lokale Fassung übernehmen", exact: true });
    await expect(choose).toBeDisabled();
    await dialog
      .getByRole("button", { name: "Cloud-Fassung zum Vergleich laden", exact: true })
      .click();
    await expect(choose).toBeEnabled();
    await dialog.getByText("Anfang · Im Papierkorb", { exact: true }).click();
    await expect(dialog).toContainText("Die andere Fassung liegt im Papierkorb.");
    // Wait for what is on screen to settle, not for `finished` promises: loading the cloud
    // version toggles `disabled` on the sign-out button inside the collapsed "Technische
    // Details", and Chromium never resolves `finished` for a transition in a closed <details>
    // even though its playState reads "finished".
    await expect
      .poll(() =>
        dialog.evaluate(
          (element) =>
            element
              .getAnimations({ subtree: true })
              .filter((animation) => animation.pending || animation.playState === "running").length,
        ),
      )
      .toBe(0);
    const axe = await new AxeBuilder({ page })
      .include('[role="dialog"]')
      .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
      .analyze();
    expect(axe.violations).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath(`cloud-conflict-${theme}.png`) });
    await choose.click();
    const confirmation = page.getByRole("alertdialog", {
      name: "Lokale Fassung übernehmen",
      exact: true,
    });
    await confirmation
      .getByRole("button", { name: "Diese Fassung übernehmen", exact: true })
      .click();
    await expect(dialog).toContainText("Der Cloud-Speicher ist voll.");
    expect(submitted).toEqual({
      worldId: world.id,
      action: "keep-local",
      expectedGeneration: 2,
      expectedLocalFingerprint: status.localFingerprint,
    });
    expect(await (await page.request.get(`/api/manuscript?world=${world.id}`)).json()).toEqual(
      baseline,
    );
    await expect(choose).toBeDisabled();
    await dialog.getByRole("button", { name: "Dialog schließen", exact: true }).click();
    await expect(page.getByLabel("Kapiteltext")).toContainText(local.chapters[0].body);
  });
}

test("Signing out of the sync endpoint works from the technical details and asks for the sign-in again", async ({
  page,
}) => {
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, `Abmelden ${crypto.randomUUID()}`);
  let signedIn = true;
  let logouts = 0;
  const endpoint = "https://cloud.example.test";
  await page.route("**/api/backup/login?*", (route) =>
    route.fulfill({ json: { ok: true, configured: true, endpoint, signedIn } }),
  );
  await page.route("**/api/backup/logout?*", (route) => {
    logouts += 1;
    signedIn = false;
    return route.fulfill({ json: { ok: true, signedIn: false } });
  });
  await page.route("**/api/sync?*", (route) =>
    route.fulfill({
      json: {
        ok: true,
        configured: true,
        endpoint,
        mode: "manual",
        state: "synced",
        localFingerprint: "a".repeat(64),
        baseGeneration: 1,
        remote: { generation: 1, snapshotId: "b".repeat(64) },
        lastSyncedAt: "2026-09-19T09:00:00Z",
        account: {
          accountId: "konto",
          access: "read-write",
          usedBytes: 1048576,
          limitBytes: 2097152,
          deleteAfter: null,
        },
      },
    }),
  );
  await page.goto(`/?world=${world.id}`);
  await expect(page.getByRole("toolbar", { name: "Manuskript", exact: true })).toBeVisible(
    REAL_ANSWER,
  );
  await page.getByRole("button", { name: "Mehr", exact: true }).click();
  await page.getByRole("menuitem", { name: "Versionen & Sicherungen", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Versionen & Sicherungen", exact: true });
  await dialog.getByRole("tab", { name: "Mit anderen Geräten abgleichen", exact: true }).click();
  await dialog.getByText("Technische Details", { exact: true }).click();
  await dialog.getByRole("button", { name: "Abmelden", exact: true }).click();
  await expect(
    dialog.getByRole("button", { name: "Bei der Sicherung anmelden", exact: true }),
  ).toBeVisible();
  expect(logouts).toBe(1);
  await expect(dialog.getByRole("button", { name: "Abmelden", exact: true })).toHaveCount(0);
});

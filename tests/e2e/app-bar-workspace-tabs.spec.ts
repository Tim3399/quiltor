import type { Page, Route } from "@playwright/test";
import { DICTIONARIES } from "../world/index.mjs";
import { fulfillRevisionConflict } from "./support/application-api";
import { mockExampleWorld } from "./support/example-world";
import { presetGermanInterface } from "./support/interface";
import { expect, test } from "./support/transient-network";

/*
 * The workspace tabs are the last thing in the app bar to give way (F-R2-1). Between the
 * breakpoint that hides the action labels and the width where everything fits, a long world
 * name and the "saved a minute ago" status once squeezed the five tabs down to "T…", "Fi…".
 * The name, the status and the action labels must give way first -- and only where the room
 * is really missing. A failed save (A6a) stays whole and explains itself on demand; it
 * hides the brand's small line and, below the width where they fit beside its buttons, the
 * action labels, and the brand's world name narrows rather than running under the tabs (D-691,
 * F-R2-1-5, T-566).
 */

const WORKSPACES = ["Text", "Figuren", "Timeline", "Orte", "Storyboard"] as const;
const CONFLICT =
  "Die gespeicherte Fassung hat sich geändert. Bewahre deinen Entwurf auf und vergleiche ihn mit der gespeicherten Fassung.";
const LONG_NAME = DICTIONARIES.de["x.world.long-title"];
const SHORT_NAME = DICTIONARIES.de["x.world.short-title"];
const ERROR_ID = "k3f9q2m8x1c7v4za";

/** How the save fails: a refused revision, an ended session, or a server error with an id. */
type Failure = "conflict" | "session" | "error-id";

function fulfillFailure(route: Route, failure: Failure) {
  if (failure === "conflict") return fulfillRevisionConflict(route, 1, 2);
  if (failure === "session") {
    return route.fulfill({
      status: 401,
      json: { ok: false, error: { code: "auth.unauthenticated", retryable: false } },
      headers: { "Content-Type": "application/json" },
    });
  }
  return route.fulfill({
    status: 503,
    json: { ok: false, error: { code: "storage.unavailable", retryable: true } },
    headers: { "Content-Type": "application/json", "X-Request-Id": ERROR_ID },
  });
}

async function openWorld(
  page: Page,
  width: number,
  {
    title = LONG_NAME,
    conflict = false,
    failure = conflict ? "conflict" : undefined,
  }: { title?: string; conflict?: boolean; failure?: Failure } = {},
) {
  await page.clock.install({ time: new Date("2026-01-01T10:00:00") });
  await page.setViewportSize({ width, height: 800 });
  await presetGermanInterface(page);
  await mockExampleWorld(page, {
    include: ["base", "edge"],
    world: { id: "example-world", title, backupUrl: "", updated: "2026-01-12T09:30:00Z" },
  });
  if (failure) {
    // The conflict: a second tab has saved the chapter meanwhile (T-421).
    await page.route("**/api/manuscript*", (route) =>
      route.request().method() === "GET" ? route.fallback() : fulfillFailure(route, failure),
    );
  }
  await page.goto("/?world=example-world");
  await expect(page.getByRole("toolbar", { name: "Manuskript" })).toBeVisible();
  // One edit; the autosave waits a moment before it writes.
  await page.getByLabel("Kapiteltext").click();
  await page.keyboard.type(" ");
  const status = page.locator(".app-save-status");
  await page.clock.runFor(5_000);
  if (failure) {
    await expect(status).toHaveAttribute("data-phase", "error", { timeout: 15_000 });
    return;
  }
  await expect(status).toHaveAttribute("data-phase", "saved", { timeout: 15_000 });
  // A minute later the status says when.
  await expect(async () => {
    await page.clock.runFor(30_000);
    await expect(status).toHaveText("Gespeichert · vor 1 Min.", { timeout: 500 });
  }).toPass({ timeout: 20_000 });
}

/** No part of the element is cut short: every box inside it fits its own width. */
function whole(page: Page, selector: string) {
  return page
    .locator(selector)
    .evaluate((element) =>
      [element, ...element.querySelectorAll<HTMLElement>("*")].every(
        (part) => part.scrollWidth <= part.clientWidth,
      ),
    );
}

async function expectTabsWholeAndContained(page: Page, width: number) {
  const bar = page.locator(".app-bar");
  for (const name of WORKSPACES) {
    const tab = bar.getByRole("button", { name, exact: true });
    await expect(tab).toBeVisible();
    const fit = await tab.evaluate((button) =>
      [button, ...button.querySelectorAll<HTMLElement>("*")].every(
        (part) => part.scrollWidth <= part.clientWidth,
      ),
    );
    expect(fit, `the tab "${name}" shows its whole label at ${width} px`).toBe(true);
  }
  const contained = await bar.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return [...element.querySelectorAll<HTMLElement>("button, [role=status], [role=alert]")].every(
      (child) => {
        const rect = child.getBoundingClientRect();
        return rect.width === 0 || (rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5);
      },
    );
  });
  expect(contained, `nothing runs out of the app bar at ${width} px`).toBe(true);
}

/** The brand ends before the first tab begins: nothing of it runs under "Text". */
async function expectBrandClearOfTabs(page: Page, width: number) {
  const bar = page.locator(".app-bar");
  const brand = await bar.locator(".brand").boundingBox();
  const first = await bar.getByRole("button", { name: "Text", exact: true }).boundingBox();
  expect(brand && first, "the brand and the first tab are laid out").toBeTruthy();
  expect(
    brand!.x + brand!.width,
    `the brand ends before the tab "Text" at ${width} px`,
  ).toBeLessThanOrEqual(first!.x + 0.5);
}

async function expectActionLabels(page: Page) {
  const labels = page.locator(".app-bar .global-action__content");
  for (const text of ["Assistent", "Suche"]) {
    await expect(labels.filter({ hasText: text }), `"${text}" stands in the bar`).toBeVisible();
  }
}

for (const width of [1100, 1140, 1180, 1240]) {
  test(`App bar at ${width} px: a long world name leaves the five tabs whole`, async ({ page }) => {
    await openWorld(page, width);
    await expectTabsWholeAndContained(page, width);
  });

  test(`App bar at ${width} px: a save conflict leaves the tabs and the error whole`, async ({
    page,
  }) => {
    await openWorld(page, width, { conflict: true });
    await expectTabsWholeAndContained(page, width);
    const label = await whole(page, ".app-save-status .save-status-component__state");
    expect(label, `the error label is whole at ${width} px`).toBe(true);
  });
}

for (const width of [1100, 1140, 1180]) {
  test(`App bar at ${width} px: a save conflict keeps the brand clear of the tabs`, async ({
    page,
  }) => {
    await openWorld(page, width, { conflict: true });
    await expectBrandClearOfTabs(page, width);
    await expect(page.locator(".app-bar .brand small")).toBeHidden();
  });
}

for (const width of [1100, 1140, 1180]) {
  test(`App bar at ${width} px: without an error the brand keeps its small line`, async ({
    page,
  }) => {
    await openWorld(page, width);
    await expectBrandClearOfTabs(page, width);
    await expect(page.locator(".app-bar .brand small")).toBeVisible();
  });
}

for (const width of [1100, 1140, 1180, 1440]) {
  test(`App bar at ${width} px: an ended session's third button leaves the bar whole`, async ({
    page,
  }) => {
    await openWorld(page, width, { failure: "session" });
    // Recovery gives sign-in its label's room (D-691): an icon with its name, and its title for
    // the pointer. From 1400 px there is room for both (T-566).
    const recovery = page.locator(".app-bar").getByRole("button", { name: "Entwurf retten" });
    await expect(recovery).toBeVisible();
    await expect(recovery).toHaveAttribute("title", "Entwurf retten");
    await expect(recovery.locator(".app-save-recovery__label")).toBeVisible({
      visible: width >= 1400,
    });
    await expect(
      page.locator(".app-bar").getByRole("button", { name: "In neuem Tab anmelden" }),
    ).toBeVisible();
    await expectTabsWholeAndContained(page, width);
    await expectBrandClearOfTabs(page, width);
    const label = await whole(page, ".app-save-status .save-status-component__state");
    expect(label, `the error label is whole at ${width} px`).toBe(true);
  });
}

test("App bar at 1100 px: a failure with an error id leaves the bar whole", async ({ page }) => {
  await openWorld(page, 1100, { failure: "error-id" });
  await expect(page.locator(".app-save-status")).toHaveAttribute("data-error-id", "");
  await expectTabsWholeAndContained(page, 1100);
  await expectBrandClearOfTabs(page, 1100);
  const label = await whole(page, ".app-save-status .save-status-component__state");
  expect(label, "the error label is whole at 1100 px").toBe(true);
});

for (const width of [1100, 1280, 1399]) {
  for (const [name, title] of [
    ["short", SHORT_NAME],
    ["long", LONG_NAME],
  ] as const) {
    test(`App bar at ${width} px, ${name} name: a save conflict hides the action labels`, async ({
      page,
    }) => {
      await openWorld(page, width, { title, conflict: true });
      await expectTabsWholeAndContained(page, width);
      // The error takes the labels' place (D-691); the actions keep their icons.
      const labels = page.locator(".app-bar .global-action__content");
      for (const [text, name] of [
        ["Assistent", "Lokalen Assistenten öffnen"],
        ["Suche", "Suche öffnen"],
      ]) {
        await expect(labels.filter({ hasText: text }), `"${text}" makes room`).toBeHidden();
        const action = page.locator(".app-bar").getByRole("button", { name, exact: true });
        await expect(action).toBeVisible();
      }
      const label = await whole(page, ".app-save-status .save-status-component__state");
      expect(label, `the error label is whole at ${width} px`).toBe(true);
    });
  }
}

/** What stands in words from each edge of the ladder on, and only from there (T-566). */
const LABEL_EDGES = [
  { failure: "conflict", width: 1399, actions: false, recovery: true },
  { failure: "conflict", width: 1400, actions: true, recovery: true },
  { failure: "error-id", width: 1400, actions: true, recovery: true },
  { failure: "session", width: 1399, actions: false, recovery: false },
  { failure: "session", width: 1400, actions: false, recovery: true },
  { failure: "session", width: 1599, actions: false, recovery: true },
  { failure: "session", width: 1600, actions: true, recovery: true },
] as const;

for (const { failure, width, actions, recovery } of LABEL_EDGES) {
  for (const [name, title] of [
    ["short", SHORT_NAME],
    ["long", LONG_NAME],
  ] as const) {
    test(`App bar at ${width} px, ${name} name: a failed save (${failure}) keeps the labels that fit`, async ({
      page,
    }) => {
      await openWorld(page, width, { title, failure });
      const labels = page.locator(".app-bar .global-action__content");
      for (const text of ["Assistent", "Suche"]) {
        await expect(labels.filter({ hasText: text }), `"${text}"`).toBeVisible({
          visible: actions,
        });
      }
      await expect(page.locator(".app-save-recovery__label")).toBeVisible({ visible: recovery });
      await expectTabsWholeAndContained(page, width);
      await expectBrandClearOfTabs(page, width);
      const label = await whole(page, ".app-save-status .save-status-component__state");
      expect(label, `the error label is whole at ${width} px`).toBe(true);
      if (recovery) {
        const button = await whole(page, ".app-save-recovery");
        expect(button, `"Entwurf retten" is whole at ${width} px`).toBe(true);
      }
      // Room is what the bar has left for the world name: a short one is never cut.
      const room = await page.locator(".app-bar").evaluate((bar) => {
        const world = bar.querySelector(".brand span") as HTMLElement;
        const tabs = bar.querySelector(".workspace-switch") as HTMLElement;
        const rest = bar.querySelector(".global-actions") as HTMLElement;
        const free = rest.getBoundingClientRect().left - tabs.getBoundingClientRect().right;
        return { shown: world.clientWidth, needed: world.scrollWidth, free: Math.round(free) };
      });
      test.info().annotations.push({
        type: "app bar",
        description: `${failure} ${width} ${name}: ${JSON.stringify(room)}`,
      });
      if (title === SHORT_NAME) expect(room.shown).toBeGreaterThanOrEqual(room.needed);
      else expect(room.shown, "the long name keeps some letters").toBeGreaterThanOrEqual(40);
    });
  }
}

for (const width of [1280, 1440]) {
  test(`App bar at ${width} px: a short world name keeps the brand at its resting width`, async ({
    page,
  }) => {
    await openWorld(page, width, { title: SHORT_NAME });
    await expectActionLabels(page);
    const brand = await page.locator(".app-bar .brand").evaluate((el) => el.clientWidth);
    expect(brand, "the brand keeps its 132 px resting width").toBeGreaterThanOrEqual(132);
  });
}

test("A save conflict explains itself from its label, by keyboard, and saves nothing", async ({
  page,
}) => {
  await openWorld(page, 1280, { conflict: true });
  let saves = 0;
  page.on("request", (request) => {
    if (request.url().includes("/api/manuscript") && request.method() !== "GET") saves += 1;
  });
  // The label is a button named by its own visible text; it only opens the explanation.
  const label = page.getByRole("button", { name: "Nicht gespeichert", exact: true });
  await expect(label).toHaveAttribute("aria-expanded", "false");
  await page.locator(".app-bar").getByRole("button", { name: "Suche öffnen", exact: true }).focus();
  await expect(async () => {
    await page.keyboard.press("Tab");
    await expect(label).toBeFocused({ timeout: 200 });
  }).toPass({ timeout: 10_000 });
  await expect(page.getByRole("tooltip")).toHaveText(CONFLICT);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tooltip")).toBeHidden();
  await expect(label).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tooltip")).toHaveText(CONFLICT);
  await expect(label).toHaveAttribute("aria-expanded", "true");
  await page.clock.runFor(5_000);
  expect(saves, "Enter on the label starts no save").toBe(0);
  // The retry button carries no second copy of the text.
  await expect(page.getByRole("tooltip", { includeHidden: true })).toHaveCount(1);
});

test.describe("on a touch screen", () => {
  test.use({ hasTouch: true });

  test("A save conflict explains itself when its label is tapped, and saves nothing", async ({
    page,
  }) => {
    await openWorld(page, 1280, { conflict: true });
    let saves = 0;
    page.on("request", (request) => {
      if (request.url().includes("/api/manuscript") && request.method() !== "GET") saves += 1;
    });
    await page.getByRole("button", { name: "Nicht gespeichert", exact: true }).tap();
    await expect(page.getByRole("tooltip")).toHaveText(CONFLICT);
    await page.clock.runFor(5_000);
    expect(saves, "a tap on the label starts no save").toBe(0);
  });
});

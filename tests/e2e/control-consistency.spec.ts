import type { Page } from "@playwright/test";
import { seedExampleWorld } from "./support/example-world";
import { expect, test } from "./support/world-fixture";

async function openWorld(page: Page) {
  const world = await seedExampleWorld(page);
  await page.getByRole("textbox", { name: "Kapiteltitel" }).waitFor();
  return world;
}

/** Waits until the server holds the figure's favourite flag, so a reload starts from it. */
async function storedImportant(page: Page, worldId: string, figureId: string, important: boolean) {
  await expect
    .poll(async () => {
      const response = await page.request.get(`/api/state?world=${worldId}`);
      const nodes = (await response.json()).payload.nodes as { id: string; important?: boolean }[];
      return Boolean(nodes.find((node) => node.id === figureId)?.important);
    })
    .toBe(important);
}

/** The story world as the server holds it; the timeline's moments are part of it. */
async function storedWorld(page: Page, worldId: string) {
  const response = await page.request.get(`/api/state?world=${worldId}`);
  return JSON.stringify((await response.json()).payload);
}

async function visualState(page: Page, accessibleName: string) {
  return page.getByRole("button", { name: accessibleName }).evaluate((button) => {
    const style = getComputedStyle(button);
    return {
      background: style.backgroundColor,
      border: style.borderColor,
      color: style.color,
    };
  });
}

test("priority and timeline controls keep visible states and usable targets", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name === "regular",
    "Wide and compact cover regular and touch targets.",
  );
  const world = await openWorld(page);
  // A figure that is not a favourite yet; Mara already is one.
  const figure = world.text("el.iven.name");
  const expectedHeight = testInfo.project.name === "compact" ? 44 : 36;

  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((value) => localStorage.setItem("quiltor-theme", value), theme);
    await page.reload();

    await page.getByRole("button", { name: "Figuren", exact: true }).click();
    await page.locator(".story-node", { hasText: figure }).dispatchEvent("click");
    const priority = page.getByRole("button", { name: "Figur favorisieren" });
    await expect(priority).toHaveAttribute("aria-pressed", "false");
    await priority.evaluate(async (button) => {
      await Promise.all(button.getAnimations().map((animation) => animation.finished));
    });
    const inactive = await visualState(page, "Figur favorisieren");
    await priority.focus();
    await page.keyboard.press("Space");
    const active = page.getByRole("button", { name: "Favorit entfernen" });
    await expect(active).toHaveAttribute("aria-pressed", "true");
    await active.evaluate((button) => button.blur());
    await active.evaluate(async (button) => {
      await Promise.all(button.getAnimations().map((animation) => animation.finished));
    });
    expect(await visualState(page, "Favorit entfernen")).not.toEqual(inactive);
    // Each theme starts from a figure that is not a favourite. Whether the autosave of the
    // first pass landed before its reload is timing, so the pass undoes its change and waits
    // until the server holds that, instead of relying on the save being lost.
    await storedImportant(page, world.id, world.ids.figures.iven, true);
    await active.click();
    await expect(priority).toHaveAttribute("aria-pressed", "false");
    await storedImportant(page, world.id, world.ids.figures.iven, false);

    await page.getByRole("button", { name: "Timeline", exact: true }).click();
    // On a phone the moment's form waits behind one button; wider, the details window is open.
    if (testInfo.project.name === "compact") {
      await page.getByRole("button", { name: "Zeitpunkt öffnen" }).click();
    }
    const addEnd = page.getByRole("button", { name: "Ende hinzufügen" });
    await expect(addEnd).toBeVisible();
    await expect
      .poll(() => addEnd.evaluate((button) => button.getBoundingClientRect().height))
      .toBeGreaterThanOrEqual(expectedHeight);
    const beforeEnd = await storedWorld(page, world.id);
    await addEnd.focus();
    await page.keyboard.press("Space");
    const removeEnd = page.getByRole("button", { name: "Ende entfernen" });
    await expect(removeEnd).toBeVisible();
    await expect
      .poll(() => removeEnd.evaluate((button) => button.getBoundingClientRect().height))
      .toBeGreaterThanOrEqual(expectedHeight);
    // As with the favourite: the pass takes its change back and waits until the server holds
    // that. A reload with the change unsaved keeps it as a draft and offers it (T-427).
    await expect.poll(() => storedWorld(page, world.id)).not.toBe(beforeEnd);
    await removeEnd.click();
    await expect(addEnd).toBeVisible();
    await expect.poll(() => storedWorld(page, world.id)).toBe(beforeEnd);
  }
});

test("the month of a moment's date is not covered by the field's arrow", async ({
  page,
}, testInfo) => {
  await openWorld(page);
  await page.getByRole("button", { name: "Timeline", exact: true }).click();
  if (testInfo.project.name === "compact") {
    await page.getByRole("button", { name: "Zeitpunkt öffnen" }).click();
  }
  const month = page.locator(".timeline-calendar-date").getByLabel("Monat").first();
  await expect(month).toBeVisible();
  const free = await month.evaluate((element) => {
    const select = element as HTMLSelectElement;
    const style = getComputedStyle(select);
    const pen = document.createElement("canvas").getContext("2d");
    if (!pen) throw new Error("No canvas to measure the text with.");
    pen.font = style.font;
    const text = pen.measureText(select.selectedOptions[0]?.text ?? "").width;
    // The arrow is a background picture; its left edge is the first position's offset.
    const arrow = Number(/calc\(100% - ([\d.]+)px\)/.exec(style.backgroundPosition)?.[1]);
    return select.clientWidth - arrow - Number.parseFloat(style.paddingLeft) - text;
  });
  expect(free, "the arrow covers the end of the month's name").toBeGreaterThan(4);
});

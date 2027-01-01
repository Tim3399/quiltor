import type { Page } from "@playwright/test";
import { mockAssistantStatus } from "./support/assistant";
import { keepOwnKey } from "./support/own-key";
import { seedExampleWorld } from "./support/example-world";
import { createTestWorld, expect, test } from "./support/world-fixture";

// T-275: the drawer laid its parts out on fixed grid rows. Anything the status added above the
// world update -- the engine switch, an engine panel, a notice -- pushed it into the growing row,
// and its button and scope select grew into 180 px tiles with a cut label. A hosted server shows
// the switch (D-205, Nachtrag 3); an own key (testHooks offers it, T-264) is the browser engine
// here, since the suite's browser has no WebGPU for the real one.

async function capabilities(page: Page, { hosted = false, serverAi = true } = {}) {
  if (hosted) await keepOwnKey(page);
  await page.route("**/api/capabilities", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({
      response,
      json: {
        ...body,
        instance: hosted
          ? { ...body.instance, assistantInstall: false, clientAi: true, testHooks: true }
          : body.instance,
        user: { ...body.user, serverAi },
      },
    });
  });
  await mockAssistantStatus(page, { premium: serverAi });
}

async function openAssistant(page: Page) {
  await page.getByRole("button", { name: "Lokalen Assistenten öffnen" }).click();
  const drawer = page.getByRole("complementary", { name: "Lokaler Assistent" });
  await expect(drawer).toBeVisible();
  return drawer;
}

async function expectControlsAtControlHeight(page: Page) {
  const drawer = page.getByRole("complementary", { name: "Lokaler Assistent" });
  const update = drawer.getByRole("button", { name: "Welt aktualisieren" });
  const scope = drawer.getByRole("combobox", { name: "Manuskriptbereich" });
  const metrics = await page.evaluate(
    ([updateHandle, scopeHandle]) => {
      const control = Number.parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue("--control-regular"),
      );
      const measure = (element: Element) => {
        const box = element.getBoundingClientRect();
        const label =
          element.querySelector(".ui-button__label, .ui-select-option__label") ?? element;
        return {
          height: box.height,
          cut: label.scrollWidth > label.clientWidth + 1,
          left: box.left,
          right: box.right,
        };
      };
      const section = updateHandle?.closest("section")?.getBoundingClientRect();
      return {
        control,
        update: updateHandle ? measure(updateHandle) : null,
        scope: scopeHandle ? measure(scopeHandle) : null,
        section: section ? { left: section.left, right: section.right } : null,
      };
    },
    [await update.elementHandle(), await scope.elementHandle()] as const,
  );
  expect(metrics.control).toBeGreaterThan(0);
  for (const part of [metrics.update, metrics.scope]) {
    expect(part).not.toBeNull();
    expect(part?.height).toBeLessThanOrEqual(metrics.control + 1);
    expect(part?.cut).toBe(false);
    expect(part?.left).toBeGreaterThanOrEqual((metrics.section?.left ?? 0) - 0.5);
    expect(part?.right).toBeLessThanOrEqual((metrics.section?.right ?? 0) + 0.5);
  }
}

test("on a computer of one's own the drawer names it and shows no switch", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "wide", "The drawer is a side panel only when wide.");
  await capabilities(page);
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, "Assistent auf diesem Rechner");
  await page.goto(`/?world=${world.id}`);
  const drawer = await openAssistant(page);
  await expect(drawer.getByText("Auf diesem Rechner · nur Vorschläge")).toBeVisible();
  await expect(drawer.getByRole("radiogroup", { name: "KI-Engine" })).toHaveCount(0);
  await expectControlsAtControlHeight(page);
  await testInfo.attach("assistant-drawer-local", {
    body: await drawer.screenshot(),
    contentType: "image/png",
  });
});

test("hosted with the premium role the switch offers both and the controls keep their height", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "wide", "The drawer is a side panel only when wide.");
  await capabilities(page, { hosted: true, serverAi: true });
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, "Assistent mit Premium");
  await page.goto(`/?world=${world.id}`);
  const drawer = await openAssistant(page);
  await expect(drawer.getByRole("radio", { name: "Server-KI" })).toBeChecked();
  await expect(drawer.getByText("Server-KI · nur Vorschläge")).toBeVisible();
  await drawer.getByRole("radio", { name: "Eigener Schlüssel" }).check();
  await expect(drawer.getByText("Eigener Schlüssel · nur Vorschläge")).toBeVisible();
  await expectControlsAtControlHeight(page);
  await testInfo.attach("assistant-drawer-premium", {
    body: await drawer.screenshot(),
    contentType: "image/png",
  });
});

test("hosted without the premium role the server AI is greyed out with its reason", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "wide", "The drawer is a side panel only when wide.");
  // D-T-275-F2: without WebGPU the switch also names that reason (F1). Remove navigator.gpu so
  // the description is the same on a machine whose browser has WebGPU.
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, "gpu", { get: () => undefined });
  });
  await capabilities(page, { hosted: true, serverAi: false });
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, "Assistent ohne Premium");
  await page.goto(`/?world=${world.id}`);
  const drawer = await openAssistant(page);
  await drawer.getByRole("radio", { name: "Eigener Schlüssel" }).check();
  await expect(drawer.getByText("Eigener Schlüssel · nur Vorschläge")).toBeVisible();
  // The reason is a tooltip on the greyed-out option, not a standing note (T-275-F6).
  const tooltip = page.getByRole("tooltip", {
    name: "Die Server-KI steht nur mit Premium-Berechtigung zur Verfügung.",
  });
  await expect(tooltip).toBeHidden();
  const choice = drawer.getByRole("radiogroup", { name: "KI-Engine" });
  const server = choice.getByRole("radio", { name: "Server-KI" });
  await expect(server).toBeDisabled();
  await server.hover();
  await expect(tooltip).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(tooltip).toBeHidden();
  await expect(choice).toHaveAccessibleDescription(
    "Die Server-KI steht nur mit Premium-Berechtigung zur Verfügung. Die KI im Browser braucht WebGPU, und dieser Browser bietet es nicht an. Ein aktueller Browser mit WebGPU auf einem Gerät mit Grafikchip kann es.",
  );
  await expectControlsAtControlHeight(page);
  await testInfo.attach("assistant-drawer-no-premium", {
    body: await drawer.screenshot(),
    contentType: "image/png",
  });
});

test("the world update and its scope share one line with their whole names", async ({
  page,
}, testInfo) => {
  // D-T-275-F2: since T-275 the action took the whole width and pushed the scope below it, and
  // the empty conversation's suggestions slid out of sight. Only compact may wrap the scope.
  test.skip(testInfo.project.name === "compact", "Only a compact drawer may wrap the scope.");
  await capabilities(page, { hosted: true, serverAi: true });
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, "Assistent in einer Zeile");
  await page.goto(`/?world=${world.id}`);
  const drawer = await openAssistant(page);
  const update = drawer.getByRole("button", { name: "Welt aktualisieren" });
  const scope = drawer.getByRole("combobox", { name: "Manuskriptbereich" });
  await expect(update).toBeVisible();
  await expect(scope).toBeVisible();
  const [updateBox, scopeBox] = [await update.boundingBox(), await scope.boundingBox()];
  expect(updateBox).not.toBeNull();
  expect(scopeBox).not.toBeNull();
  expect(Math.abs((updateBox?.y ?? 0) - (scopeBox?.y ?? 0))).toBeLessThanOrEqual(1);
  await expectControlsAtControlHeight(page);
});

// T-329: the generic field rule made the composer's box taller and resizable, and the field's
// margin put the send button below the box's edge; the note under them was cut off.
test("the send button ends on the message field's edge and the note stays whole", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "wide", "The drawer is a side panel only when wide.");
  await capabilities(page);
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, "Assistent Eingabezeile");
  for (const height of [900, 700]) {
    await page.setViewportSize({ width: 1280, height });
    await page.goto(`/?world=${world.id}`);
    const drawer = await openAssistant(page);
    const field = drawer.getByRole("textbox", { name: "Nachricht an den lokalen Assistenten" });
    const send = drawer.getByRole("button", { name: "Nachricht senden" });
    const geometry = await page.evaluate(
      ([fieldHandle, sendHandle, drawerHandle]) => {
        const note = drawerHandle!.querySelector("footer > small")!;
        const box = (element: Element) => element.getBoundingClientRect();
        return {
          fieldBottom: box(fieldHandle!).bottom,
          sendBottom: box(sendHandle!).bottom,
          resize: getComputedStyle(fieldHandle!).resize,
          noteBottom: box(note).bottom,
          noteCut: note.scrollHeight > note.clientHeight + 1,
          drawerBottom: box(drawerHandle!).bottom,
        };
      },
      [
        await field.elementHandle(),
        await send.elementHandle(),
        await drawer.elementHandle(),
      ] as const,
    );
    // Taken before the assertions, so a red run still leaves the picture of what broke.
    await page
      .locator(".assistant-drawer > footer")
      .screenshot({ path: testInfo.outputPath(`composer-${height}.png`) });
    expect(Math.abs(geometry.sendBottom - geometry.fieldBottom)).toBeLessThanOrEqual(0.5);
    expect(geometry.resize).toBe("none");
    expect(geometry.noteCut).toBe(false);
    expect(geometry.noteBottom).toBeLessThanOrEqual(geometry.drawerBottom + 0.5);
  }
});

// T-577: the in-browser engine's box sat flush on the sources section below it.
test("the browser engine's box keeps the same gap below as above", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, "gpu", {
      get: () => ({ requestAdapter: async () => ({ info: { vendor: "apple" } }) }),
    });
  });
  await capabilities(page, { hosted: true, serverAi: true });
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, "Assistent im Browser");
  await page.goto(`/?world=${world.id}`);
  await page.getByRole("button", { name: "Lokalen Assistenten öffnen" }).click();
  await page.getByRole("radio", { name: "Im Browser" }).check();
  await expect(page.locator(".webllm-panel")).toBeVisible();
  // One reading for all boxes: the compact sheet may still be sliding in.
  const gaps = await page.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    const panel = box(".webllm-panel");
    return {
      above: panel.top - box(".assistant-engine-choice").bottom,
      below: box(".assistant-scope").top - panel.bottom,
    };
  });
  expect(gaps.above).toBeGreaterThan(0);
  expect(Math.abs(gaps.below - gaps.above), JSON.stringify(gaps)).toBeLessThanOrEqual(0.5);
});

// T-578: the field was two lines high whatever it held, so the button hung below its middle.
test("the send and stop button is centred on one line and ends on the edge of more", async ({
  page,
}) => {
  await capabilities(page);
  // The answer never comes, so the composer stays in its stop state.
  await page.route("**/api/assistant/jobs", () => {});
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, "Assistent Knopf");
  await page.goto(`/?world=${world.id}`);
  await page.getByRole("button", { name: "Lokalen Assistenten öffnen" }).click();
  const field = page.getByRole("textbox", { name: "Nachricht an den lokalen Assistenten" });
  const measure = () =>
    page.evaluate(() => {
      const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      const input = box(".assistant-composer-input");
      const button = box(".assistant-composer-action");
      return {
        height: input.height,
        control: Number.parseFloat(
          getComputedStyle(document.querySelector(".assistant-composer-input")!).minHeight,
        ),
        centres: button.top + button.height / 2 - (input.top + input.height / 2),
        bottoms: button.bottom - input.bottom,
        // The content line of the panel: the chapter picker spans it from edge to edge.
        right: button.right - box(".assistant-chapter-picker").right,
      };
    });

  await field.fill("Kurz");
  const one = await measure();
  expect(one.height, JSON.stringify(one)).toBeLessThanOrEqual(one.control + 0.5);
  expect(Math.abs(one.centres), JSON.stringify(one)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(one.right), JSON.stringify(one)).toBeLessThanOrEqual(0.5);

  await field.fill("Erste Zeile\nzweite Zeile\ndritte Zeile");
  const several = await measure();
  expect(several.height, JSON.stringify(several)).toBeGreaterThan(several.control + 10);
  expect(Math.abs(several.bottoms), JSON.stringify(several)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(several.right), JSON.stringify(several)).toBeLessThanOrEqual(0.5);

  await field.fill("Zeile\n".repeat(20));
  const long = await measure();
  expect(long.height, "the field stops growing").toBeLessThanOrEqual(long.control * 3);

  await field.fill("Kurz");
  await field.press("Enter");
  await expect(page.getByRole("button", { name: "Anfrage abbrechen" })).toBeVisible();
  await field.evaluate((element) => element.blur());
  const stop = await measure();
  expect(Math.abs(stop.bottoms), JSON.stringify(stop)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(stop.right), JSON.stringify(stop)).toBeLessThanOrEqual(0.5);
});

// T-540: the chapter picker under the composer showed a horizontal scroll bar although every
// title fit. The list was as wide as the popover's border box cap, 2px more than the popover's
// content box inside its border, so the popover scrolled sideways. A long title wraps instead.
test("The chapter picker never scrolls sideways and shows a long title in full", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "wide", "The test sets both widths itself.");
  await page.addInitScript(() => localStorage.setItem("quiltor-interface-language", "de"));
  await capabilities(page);
  const world = await seedExampleWorld(page, { include: ["base", "edge"], open: false });
  const title = world.text("ch.x-long-title.title");
  for (const viewport of [
    { name: "wide", width: 1280, height: 800 },
    { name: "narrow", width: 360, height: 780 },
  ]) {
    await test.step(viewport.name, async () => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto(`/?world=${world.id}`);
      // Wide it is a side panel, narrow a sheet: either way the composer is the same.
      await page.getByRole("button", { name: "Lokalen Assistenten öffnen" }).click();
      await expect(
        page
          .getByRole("complementary", { name: "Lokaler Assistent" })
          .or(page.getByRole("dialog", { name: "Lokaler Assistent" })),
      ).toBeVisible();
      await page.getByRole("button", { name: "Kontext: gesamte Welt", exact: true }).click();
      const picker = page.getByRole("dialog", { name: "Kapitel einzeln auswählen", exact: true });
      await expect(picker).toBeVisible();
      const long = picker.getByRole("checkbox", { name: title, exact: false });
      await long.scrollIntoViewIfNeeded();
      await picker.screenshot({ path: testInfo.outputPath(`chapter-picker-${viewport.name}.png`) });
      const metrics = await picker.evaluate((popover) => {
        const list = popover.querySelector(".assistant-chapter-picker-list")!;
        const sideways = (element: Element) => ({
          scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth,
        });
        const labels = [...popover.querySelectorAll(".ui-checkbox__label")];
        const right = list.getBoundingClientRect().right;
        return {
          popover: sideways(popover),
          list: sideways(list),
          labelsPastList: labels
            .filter((label) => label.getBoundingClientRect().right > right + 0.5)
            .map((label) => label.textContent),
          labelsCut: labels
            .filter((label) => label.scrollWidth > label.clientWidth + 1)
            .map((label) => label.textContent),
        };
      });
      expect(metrics.popover.scrollWidth, JSON.stringify(metrics)).toBeLessThanOrEqual(
        metrics.popover.clientWidth,
      );
      expect(metrics.list.scrollWidth, JSON.stringify(metrics)).toBeLessThanOrEqual(
        metrics.list.clientWidth,
      );
      expect(metrics.labelsPastList, "labels reaching past the list").toEqual([]);
      expect(metrics.labelsCut, "labels cut off").toEqual([]);
      // The whole title is there to read, wrapped over several lines.
      const label = picker.locator(".ui-checkbox__label", { hasText: title });
      await expect(label).toHaveText(new RegExp(`${title}$`));
      const lines = await label.evaluate((element) => {
        const box = element.getBoundingClientRect();
        // In font sizes: one line is about 1.2 to 1.5 of them, two lines at least twice that.
        return box.height / Number.parseFloat(getComputedStyle(element).fontSize);
      });
      expect(lines, "the long title wraps").toBeGreaterThan(2.2);
      await page.keyboard.press("Escape");
    });
  }
});

import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { seedExampleWorld } from "./support/example-world";
import { expect, test } from "./support/world-fixture";

/**
 * T-326: the timeline strip on the figure board, where the minimap leaves it narrow.
 *
 * The user's screenshot: the first moment "Ankunft im Nordh" cut off by the edge of the
 * track, an empty sliver beside it where the new-moment field had been squeezed, and the
 * moment's number stuck to the top edge. Since T-328 the strip is docked above the canvas and
 * spans its whole width, so the minimap no longer narrows it; the open inspector still does.
 * At every width below the strip has to keep its parts readable.
 */
const WIDTHS = [1100, 1180, 1280, 1366, 1440];

type Box = { left: number; right: number; top: number; bottom: number; width: number };

async function measure(page: Page) {
  return page.locator(".timeline-strip").evaluate((strip) => {
    const box = (element: Element | null): Box | null => {
      if (!element) return null;
      const r = element.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width };
    };
    // The track is itself the ScrollArea that clips its content.
    const viewport = strip.querySelector(".timeline-track");
    const first = strip.querySelector(".timeline-moment");
    const title = first?.querySelector(".timeline-moment-copy b") as HTMLElement | null;
    return {
      strip: box(strip),
      track: box(viewport),
      button: box(first?.querySelector(".timeline-moment-button") ?? null),
      number: box(first?.querySelector(":scope > span") ?? null),
      titleField: box(strip.querySelector(".timeline-title")),
      dateField: box(strip.querySelector(".timeline-add .timeline-date")),
      add: box(strip.querySelector(".timeline-add")),
      truncated: title ? title.scrollWidth > title.clientWidth + 1 : false,
      buttonTitle: first?.querySelector(".timeline-moment-button")?.getAttribute("title") ?? null,
      pageScroll: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
}

for (const width of WIDTHS) {
  test(`The timeline strip keeps its first moment, number and add field readable at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 860 });
    const world = await seedExampleWorld(page, { open: false });
    const momentTitle = world.text("moment.t1.title");
    await page.goto(`/?world=${world.id}`);
    await page.getByRole("button", { name: "Figuren", exact: true }).click();
    const strip = page.locator(".timeline-strip");
    await expect(strip).toBeVisible();
    await expect(strip.getByRole("button", { name: momentTitle })).toBeVisible();

    // The strip as the user saw it, for the before/after record (orchestrator/belege).
    await strip.screenshot({ path: testInfo.outputPath(`timeline-strip-${width}.png`) });
    const m = await measure(page);
    const where = JSON.stringify(m);
    expect(m.strip && m.track && m.button && m.number && m.titleField, where).toBeTruthy();
    const {
      strip: s,
      track: t,
      button: b,
      number: n,
      titleField: f,
      add: a,
    } = m as Required<{
      [K in keyof typeof m]: NonNullable<(typeof m)[K]>;
    }>;

    // No overflow: the strip's parts stay inside the strip, the page does not scroll sideways.
    expect(m.pageScroll, `page scrolls sideways: ${where}`).toBeLessThanOrEqual(0);
    expect(a.left, `add controls start left of the strip: ${where}`).toBeGreaterThanOrEqual(
      s.left - 1,
    );
    expect(a.right, `add controls run past the strip: ${where}`).toBeLessThanOrEqual(s.right + 1);

    // The first moment is whole: not cut off by the edge of the track.
    expect(b.left, `moment starts outside the track: ${where}`).toBeGreaterThanOrEqual(t.left - 1);
    expect(b.right, `moment is cut off by the track: ${where}`).toBeLessThanOrEqual(t.right + 1);
    // A title that still does not fit ends in an ellipsis and keeps the whole one as a tooltip.
    if (m.truncated) expect(m.buttonTitle, where).toBe(momentTitle);

    // No empty cell: the new-moment field keeps the width it is drawn with.
    expect(f.width, `new-moment field squeezed: ${where}`).toBeGreaterThanOrEqual(120);

    // The number sits fully inside the track, clear of its top edge.
    expect(n.top, `number clipped at the top edge: ${where}`).toBeGreaterThanOrEqual(t.top);
    expect(n.top, `number above the strip: ${where}`).toBeGreaterThan(s.top);
  });
}

/**
 * T-328: the strip docked above the canvas. Every change of its height moves the canvas's
 * top edge, and without a correction every node would jump by as much -- 58px when showing
 * it, 80px when choosing a moment at desk width, 136px at hand width.
 */
for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`A node stays in place while the docked strip changes height at ${viewport.width}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const world = await seedExampleWorld(page, { open: false });
    await page.goto(`/?world=${world.id}`);
    await page.getByRole("button", { name: "Figuren", exact: true }).click();
    const strip = page.locator(".timeline-strip");
    await expect(strip).toBeVisible();
    const node = page.locator(".story-node").first();
    await expect(node).toBeVisible();
    const position = async () => {
      const box = await node.boundingBox();
      return box ? { x: box.x, y: box.y } : null;
    };
    // The strip's new height is in the layout from the commit on, but the canvas's offset follows
    // from a ResizeObserver, which the browser delivers in its next frame, before it paints. A
    // read between the two sees the node displaced by the strip's whole change (104px for the
    // detail row), which no one ever sees. Two frames leave that window behind (T-647, D-647-3);
    // the spec after this one measures the offset inside it.
    const settled = () =>
      page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
    const near = async (expected: { x: number; y: number } | null, step: string) => {
      await settled();
      const now = await position();
      expect(now, step).not.toBeNull();
      expect(Math.abs((now?.x ?? 0) - (expected?.x ?? 0)), step).toBeLessThanOrEqual(1);
      expect(Math.abs((now?.y ?? 0) - (expected?.y ?? 0)), step).toBeLessThanOrEqual(1);
    };
    const start = await position();
    const heightBefore = (await strip.boundingBox())?.height ?? 0;

    await strip.getByRole("button", { name: world.text("moment.t1.title") }).click();
    await expect.poll(async () => (await strip.boundingBox())?.height ?? 0).not.toBe(heightBefore);
    await near(start, "after choosing a moment");

    await strip.getByRole("button", { name: "Gesamtsicht", exact: true }).click();
    await expect.poll(async () => (await strip.boundingBox())?.height ?? 0).toBe(heightBefore);
    await near(start, "back in the overview");

    const toggle = page.getByRole("button", { name: "Zeit", exact: true });
    await toggle.click();
    await expect(strip).toHaveCount(0);
    await near(start, "after hiding the strip");

    await toggle.click();
    await expect(strip).toBeVisible();
    await near(start, "after showing it again");
  });
}

/**
 * T-647: the correction lands before the browser paints. A ResizeObserver created after the
 * product's own is notified after it, in the same frame and before the paint, so the node
 * has to be back in place when it runs. Without the correction the node is 104px off there.
 */
for (const step of ["choosing a moment", "going back to the overview"]) {
  test(`A node is back in place before the paint after ${step}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const world = await seedExampleWorld(page, { open: false });
    await page.goto(`/?world=${world.id}`);
    await page.getByRole("button", { name: "Figuren", exact: true }).click();
    const strip = page.locator(".timeline-strip");
    await expect(strip).toBeVisible();
    const node = page.locator(".story-node").first();
    await expect(node).toBeVisible();
    const momentButton = strip.getByRole("button", { name: world.text("moment.t1.title") });
    if (step === "going back to the overview") {
      await momentButton.click();
      await expect(strip.getByRole("button", { name: "Gesamtsicht", exact: true })).toBeVisible();
    }
    // Let the board settle: the first fit and the strip's own showing are over.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    const result = await page.evaluate(async (backToOverview) => {
      const stripElement = document.querySelector(".timeline-strip") as HTMLElement;
      const nodeElement = document.querySelector(".story-node") as HTMLElement;
      const buttons = Array.from(stripElement.querySelectorAll("button"));
      const button = backToOverview
        ? buttons.find((b) => b.textContent?.trim() === "Gesamtsicht")
        : stripElement.querySelector(".timeline-moment-button");
      const before = { y: nodeElement.getBoundingClientRect().y, h: stripElement.offsetHeight };
      return await new Promise<{
        before: typeof before;
        inside: { y: number; h: number };
        justAfterClick: { y: number; h: number };
      }>((resolve) => {
        let justAfterClick = { y: 0, h: 0 };
        const observer = new ResizeObserver(() => {
          observer.disconnect();
          resolve({
            before,
            justAfterClick,
            inside: { y: nodeElement.getBoundingClientRect().y, h: stripElement.offsetHeight },
          });
        });
        observer.observe(stripElement);
        (button as HTMLElement).click();
        justAfterClick = { y: nodeElement.getBoundingClientRect().y, h: stripElement.offsetHeight };
      });
    }, step === "going back to the overview");
    const where = JSON.stringify(result);
    // The probe is only meaningful if the strip did change height and the node was displaced
    // by it in the window before the correction: the window exists, and the correction closes it.
    expect(result.inside.h, where).not.toBe(result.before.h);
    expect(Math.abs(result.justAfterClick.y - result.before.y), where).toBeGreaterThan(40);
    expect(Math.abs(result.inside.y - result.before.y), where).toBeLessThanOrEqual(1);
  });
}

test("At hand width the strip sits directly on the map and leaves it at least 30%", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const world = await seedExampleWorld(page, { open: false });
  await page.goto(`/?world=${world.id}`);
  await page.getByRole("button", { name: "Figuren", exact: true }).click();
  const strip = page.locator(".timeline-strip");
  await strip.getByRole("button", { name: world.text("moment.t1.title") }).click();
  const [stage, stripBox, map] = await Promise.all([
    page.locator(".figure-stage").boundingBox(),
    strip.boundingBox(),
    page.locator(".figure-stage > .flow-area").boundingBox(),
  ]);
  const where = JSON.stringify({ stage, stripBox, map });
  expect(stage && stripBox && map, where).toBeTruthy();
  if (!stage || !stripBox || !map) return;
  expect(
    Math.abs(map.y - (stripBox.y + stripBox.height)),
    `gap under the strip: ${where}`,
  ).toBeLessThanOrEqual(1);
  // The strip may take 70% at hand width so a chosen moment's details fit (F-328-7, D-269).
  expect(map.height / stage.height, `map share: ${where}`).toBeGreaterThanOrEqual(0.3 - 0.005);
});

/**
 * F-328-7: on a phone the strip's row is capped and scrolls inside, and touch shows no
 * scrollbar. A chosen moment's details opened wholly under the strip's edge, and at 640px
 * height even the new-moment row was cut off. Both have to be in view when the author needs
 * them: the new-moment row before a moment is chosen, the details right after.
 */
for (const viewport of [
  { width: 390, height: 844 },
  { width: 360, height: 740 },
  { width: 360, height: 640 },
  { width: 320, height: 640 },
]) {
  test.describe(`On a ${viewport.width}x${viewport.height} touch screen`, () => {
    test.use({ viewport, hasTouch: true, isMobile: true });

    test("the new-moment row and a chosen moment's details are wholly in view", async ({
      page,
    }) => {
      const world = await seedExampleWorld(page, { open: false });
      await page.goto(`/?world=${world.id}`);
      await page.getByRole("button", { name: "Figuren", exact: true }).click();
      const strip = page.locator(".timeline-strip");
      await expect(strip).toBeVisible();

      const shown = (selector: string) =>
        strip.evaluate((s, sel) => {
          const el = s.querySelector(sel);
          if (!el) return null;
          const a = s.getBoundingClientRect();
          const r = el.getBoundingClientRect();
          const visible = Math.max(0, Math.min(r.bottom, a.bottom) - Math.max(r.top, a.top));
          return { share: visible / r.height, top: r.top, bottom: r.bottom, stripBottom: a.bottom };
        }, selector);

      const add = await shown(".timeline-add");
      expect(add?.share, `new-moment row: ${JSON.stringify(add)}`).toBeGreaterThanOrEqual(0.99);

      await strip.getByRole("button", { name: world.text("moment.t1.title") }).tap();
      await expect(strip.locator(".timeline-details")).toBeVisible();
      await expect
        .poll(async () => (await shown(".timeline-details"))?.share ?? 0, {
          message: "share of the details row inside the strip",
        })
        .toBeGreaterThanOrEqual(0.99);
      await page.screenshot({
        path: test.info().outputPath(`moment-${viewport.width}x${viewport.height}.png`),
      });
    });
  });
}

/**
 * F-328-8: on a phone a chosen moment used to roll the heading and the track out of the strip
 * (scrollIntoView on the details). Now the new-moment row steps aside while a moment is
 * chosen and the details are packed, so heading, track and details fit the strip together and
 * the strip starts at its top. "Gesamtsicht" brings the new-moment row back.
 */
type Share = { share: number; top: number; bottom: number } | null;

async function stripState(page: Page) {
  return page.locator(".timeline-strip").evaluate((strip) => {
    const a = strip.getBoundingClientRect();
    const share = (selector: string) => {
      const el = strip.querySelector(selector);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.height === 0) return null;
      const visible = Math.max(0, Math.min(r.bottom, a.bottom) - Math.max(r.top, a.top));
      return { share: visible / r.height, top: r.top, bottom: r.bottom };
    };
    return {
      scrollTop: strip.scrollTop,
      overflow: strip.scrollHeight - strip.clientHeight,
      heading: share(".timeline-heading"),
      track: share(".timeline-track"),
      add: share(".timeline-add"),
      details: share(".timeline-details"),
      deleteBlocked: share(".timeline-delete-blocked"),
    };
  });
}

function whole(part: Share, what: string, state: unknown) {
  expect(part?.share ?? 0, `${what}: ${JSON.stringify(state)}`).toBeGreaterThanOrEqual(0.995);
}

for (const viewport of [
  { width: 390, height: 844 },
  { width: 360, height: 740 },
  { width: 360, height: 640 },
]) {
  for (const theme of ["light", "dark"] as const) {
    test.describe(`On a ${viewport.width}x${viewport.height} touch screen in the ${theme} theme`, () => {
      test.use({ viewport, hasTouch: true, isMobile: true, colorScheme: theme });

      test("choosing a moment keeps heading, track and details whole in view without scrolling", async ({
        page,
      }) => {
        await page.addInitScript((selected) => {
          localStorage.setItem("quiltor-theme", selected);
        }, theme);
        const world = await seedExampleWorld(page, { open: false, include: ["base", "edge"] });
        await page.goto(`/?world=${world.id}`);
        await page.getByRole("button", { name: "Figuren", exact: true }).click();
        const strip = page.locator(".timeline-strip");
        await expect(strip).toBeVisible();
        // The delete note ("used by a chapter") is the tallest state of the details.
        await strip.getByRole("button", { name: world.text("moment.t3.title") }).tap();
        await expect(strip).toHaveClass(/has-moment/);
        await expect(strip.locator(".timeline-delete-blocked")).toBeVisible();

        await expect
          .poll(async () => (await stripState(page)).scrollTop, { message: "strip scroll offset" })
          .toBe(0);
        const state = await stripState(page);
        whole(state.heading, "heading", state);
        whole(state.track, "track", state);
        whole(state.details, "details", state);
        whole(state.deleteBlocked, "delete note", state);
        expect(
          state.overflow,
          `the strip needs no scrolling: ${JSON.stringify(state)}`,
        ).toBeLessThanOrEqual(1);
        // The new-moment row is not in the way: hidden, so neither seen nor focusable.
        await expect(strip.locator(".timeline-add")).toBeHidden();
        await expect(strip.getByRole("textbox", { name: "Neuer Zeitpunkt" })).toHaveCount(0);

        await page.screenshot({
          path: test.info().outputPath(`chosen-${viewport.width}x${viewport.height}-${theme}.png`),
        });
        const axe = await new AxeBuilder({ page }).include(".timeline-strip").analyze();
        expect(axe.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);

        // "Gesamtsicht" brings the new-moment row back, and the focus stays on that button.
        await strip.getByRole("button", { name: "Gesamtsicht" }).tap();
        await expect(strip).not.toHaveClass(/has-moment/);
        await expect(strip.locator(".timeline-add")).toBeVisible();
        await expect(strip.getByRole("textbox", { name: "Neuer Zeitpunkt" })).toBeVisible();
        await expect(strip.getByRole("button", { name: "Gesamtsicht" })).toBeFocused();
      });
    });
  }
}

test.describe("On a phone with a chosen moment", () => {
  test.use({ viewport: { width: 360, height: 640 }, hasTouch: true, isMobile: true });

  test("a long name and a long date stay readable and inside the strip", async ({ page }) => {
    const world = await seedExampleWorld(page, { open: false, include: ["base", "edge"] });
    await page.goto(`/?world=${world.id}`);
    await page.getByRole("button", { name: "Figuren", exact: true }).click();
    const strip = page.locator(".timeline-strip");
    await strip.getByRole("button", { name: world.text("moment.x-t4.title") }).tap();
    const name = strip.locator(".timeline-details input").first();
    const date = strip.locator(".timeline-details input[type=date]");
    await name.fill("Die lange Überfahrt der Seeschwalbe durch die gesperrte Hafeneinfahrt");
    await date.fill("2026-11-30");
    const fits = await strip.evaluate((s) => {
      const bounds = s.getBoundingClientRect();
      return Array.from(s.querySelectorAll<HTMLInputElement>(".timeline-details input")).map(
        (input) => {
          const r = input.getBoundingClientRect();
          return {
            type: input.type,
            inside: r.left >= bounds.left - 1 && r.right <= bounds.right + 1,
            width: Math.round(r.width),
            // The date's own segments are clipped when the field is narrower than its text.
            clipped: input.type === "date" ? input.scrollWidth > input.clientWidth + 1 : false,
          };
        },
      );
    });
    for (const input of fits) {
      expect(input.inside, `inside the strip: ${JSON.stringify(fits)}`).toBe(true);
      expect(input.clipped, `date clipped: ${JSON.stringify(fits)}`).toBe(false);
    }
    await expect(name).toHaveValue(/Seeschwalbe/);
  });

  test("a chosen moment that hides the focused new-moment field hands the focus on", async ({
    page,
  }) => {
    const world = await seedExampleWorld(page, { open: false });
    await page.goto(`/?world=${world.id}`);
    await page.getByRole("button", { name: "Figuren", exact: true }).click();
    const strip = page.locator(".timeline-strip");
    const field = strip.getByRole("textbox", { name: "Neuer Zeitpunkt" });
    await field.focus();
    await expect(field).toBeFocused();
    // Playback chooses a moment under the typing author; the field hides, the focus moves on.
    // Clicked in the DOM, not tapped: a tap would move the focus off the field by itself.
    await strip
      .getByRole("button", { name: world.text("moment.t1.title") })
      .evaluate((button) => (button as HTMLButtonElement).click());
    await expect(strip).toHaveClass(/has-moment/);
    await expect(field).toBeHidden();
    const focused = await page.evaluate(() => document.activeElement?.tagName);
    expect(focused, "focus must not fall back to the page").not.toBe("BODY");
  });
});

test.describe("At 200% zoom of a phone", () => {
  // 200% of 390x844 is a 195x422 viewport; the strip scrolls there, but nothing is lost.
  test.use({ viewport: { width: 195, height: 422 }, hasTouch: true, isMobile: true });

  test("every part of a chosen moment stays reachable by scrolling the strip", async ({ page }) => {
    const world = await seedExampleWorld(page, { open: false });
    await page.goto(`/?world=${world.id}`);
    await page.getByRole("button", { name: "Figuren", exact: true }).click();
    const strip = page.locator(".timeline-strip");
    await strip.getByRole("button", { name: world.text("moment.t3.title") }).tap();
    await expect(strip).toHaveClass(/has-moment/);
    // The fields stack instead of leaving the name a sliver beside the date.
    for (const selector of [".timeline-details input", ".timeline-details input[type=date]"]) {
      const width = await strip
        .locator(selector)
        .first()
        .evaluate((el) => el.getBoundingClientRect().width);
      expect(width, `${selector} is wide enough to type in`).toBeGreaterThanOrEqual(100);
    }
    for (const selector of [
      ".timeline-heading",
      ".timeline-track",
      ".timeline-details input",
      ".timeline-details input[type=date]",
      ".timeline-details .note-editor",
      ".timeline-delete-action",
    ]) {
      const target = strip.locator(selector).first();
      await target.scrollIntoViewIfNeeded();
      const reached = await target.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const s = (el.closest(".timeline-strip") as HTMLElement).getBoundingClientRect();
        return (
          r.width > 0 &&
          r.top >= s.top - 1 &&
          r.bottom <= s.bottom + 1 &&
          r.left >= s.left - 1 &&
          r.right <= s.right + 1
        );
      });
      expect(reached, `${selector} reachable inside the strip`).toBe(true);
    }
  });
});

/**
 * F-409-3: turning the phone from lying to standing while the focus is in the new-moment row. The
 * row goes away with the focus; no choice or playback step is there to hand it on, so the strip
 * does it when the window changes.
 */
test.describe("Turning a phone while the new-moment field has the focus", () => {
  test.use({ viewport: { width: 800, height: 600 }, hasTouch: true, isMobile: false });

  test("the focus goes to the chosen moment, not to the page", async ({ page }) => {
    const world = await seedExampleWorld(page, { open: false });
    await page.goto(`/?world=${world.id}`);
    await page.getByRole("button", { name: "Figuren", exact: true }).click();
    const strip = page.locator(".timeline-strip");
    const field = strip.getByRole("textbox", { name: "Neuer Zeitpunkt" });
    await field.focus();
    // Chosen in the DOM, not tapped: a tap would move the focus off the field by itself.
    await strip
      .getByRole("button", { name: world.text("moment.t1.title") })
      .evaluate((button) => (button as HTMLButtonElement).click());
    await expect(strip).toHaveClass(/has-moment/);
    await expect(field).toBeFocused();

    await page.setViewportSize({ width: 360, height: 640 });
    await expect(field).toBeHidden();
    await expect
      .poll(async () =>
        page.evaluate(() => document.activeElement?.getAttribute("aria-pressed") ?? "none"),
      )
      .toBe("true");
    const focused = await page.evaluate(() => document.activeElement?.textContent ?? "");
    expect(focused).toContain(world.text("moment.t1.title"));
  });
});

/**
 * F-409-1: above 640px the details are not packed (that is the phone layout), and the strip is
 * capped at 40% of the stage and scrolls inside. There a chosen moment's details have to be
 * brought into view as before T-409 -- scrolling the strip to its top would leave them under the
 * edge, unseen on a touch screen. The shares are those measured on 10dd659a (the state before
 * T-409), with a point of slack; the packed phone layout below 640px has its own tests above.
 */
const WIDE_SCREENS = [
  // [width, height, touch, share of the details, share of the name field] on 10dd659a
  // Wider than a phone standing up (round 1)
  [667, 320, true, 0.29, 0.62],
  [740, 360, true, 0.33, 0.82],
  [844, 390, true, 0.41, 1],
  [820, 520, true, 0.65, 1],
  [800, 600, false, 1, 1],
  [768, 1024, true, 1, 1],
  [1280, 800, false, 1, 1],
  [641, 640, true, 0.85, 1],
  [900, 760, false, 1, 1],
  // A phone of up to 640px on its side, where the phone layout applies but does not fit (round 2)
  [640, 360, true, 0.33, 1],
  [568, 320, true, 0.24, 1],
  // A phone standing up: the details stand wholly in the strip, as they did on 10dd659a
  [320, 640, true, 1, 1],
  [360, 640, true, 1, 1],
  [360, 740, true, 1, 1],
  [390, 844, true, 1, 1],
] as const;

for (const [width, height, touch, details, name] of WIDE_SCREENS) {
  test.describe(`On a ${width}x${height} ${touch ? "touch " : ""}screen`, () => {
    test.use({ viewport: { width, height }, hasTouch: touch, isMobile: false });

    test("a chosen moment's details are as much in view as before T-409", async ({
      page,
    }, testInfo) => {
      const world = await seedExampleWorld(page, { open: false });
      await page.goto(`/?world=${world.id}`);
      await page.getByRole("button", { name: "Figuren", exact: true }).click();
      const strip = page.locator(".timeline-strip");
      await expect(strip).toBeVisible();
      const moment = strip.getByRole("button", { name: world.text("moment.t1.title") });
      if (touch) await moment.tap();
      else await moment.click();
      await expect(strip).toHaveClass(/has-moment/);
      await page.waitForTimeout(500);
      await page.screenshot({ path: testInfo.outputPath(`gewaehlt-${width}x${height}.png`) });

      const share = await strip.evaluate((s) => {
        const a = s.getBoundingClientRect();
        const of = (selector: string) => {
          const el = s.querySelector(selector);
          if (!el) return 0;
          const r = el.getBoundingClientRect();
          const visible = Math.max(0, Math.min(r.bottom, a.bottom) - Math.max(r.top, a.top));
          return visible / r.height;
        };
        return {
          details: of(".timeline-details"),
          name: of(".timeline-details input"),
          scrollTop: s.scrollTop,
        };
      });
      expect(share.details, `details: ${JSON.stringify(share)}`).toBeGreaterThanOrEqual(
        details - 0.01,
      );
      expect(share.name, `name field: ${JSON.stringify(share)}`).toBeGreaterThanOrEqual(
        name - 0.02,
      );
    });
  });
}

/**
 * F-409-5 b): a moment chosen standing up and then turned (and back) must show what a fresh
 * choice shows in the new size. The strip's measure decides again at the turn.
 */
const TURNS = [
  [360, 740, 740, 360],
  [390, 844, 844, 390],
  [320, 667, 667, 320],
  [740, 360, 360, 740],
  [844, 390, 390, 844],
  [667, 320, 320, 667],
] as const;

async function detailShares(page: Page) {
  return page.locator(".timeline-strip").evaluate((s) => {
    const a = s.getBoundingClientRect();
    const of = (selector: string) => {
      const el = s.querySelector(selector);
      if (!el) return 0;
      const r = el.getBoundingClientRect();
      const visible = Math.max(0, Math.min(r.bottom, a.bottom) - Math.max(r.top, a.top));
      return visible / r.height;
    };
    return { details: of(".timeline-details"), name: of(".timeline-details input") };
  });
}

for (const [fromW, fromH, toW, toH] of TURNS) {
  test.describe(`Turning a phone from ${fromW}x${fromH} to ${toW}x${toH}`, () => {
    test.use({ viewport: { width: fromW, height: fromH }, hasTouch: true, isMobile: false });

    test("shows what a fresh choice shows in the new size", async ({ page }) => {
      const world = await seedExampleWorld(page, { open: false });
      const choose = async (target: Page) => {
        await target.goto(`/?world=${world.id}`);
        await target.getByRole("button", { name: "Figuren", exact: true }).click();
        const strip = target.locator(".timeline-strip");
        await expect(strip).toBeVisible();
        await strip.getByRole("button", { name: world.text("moment.t1.title") }).tap();
        await expect(strip).toHaveClass(/has-moment/);
        await target.waitForTimeout(500);
      };
      // Fresh in the new size, in a page of its own.
      const fresh = await page.context().newPage();
      await fresh.setViewportSize({ width: toW, height: toH });
      await choose(fresh);
      const expected = await detailShares(fresh);
      await fresh.close();

      // Chosen in the old size, then turned.
      await choose(page);
      await page.setViewportSize({ width: toW, height: toH });
      await page.waitForTimeout(700);
      const turned = await detailShares(page);
      expect(
        turned.details,
        `details after the turn: ${JSON.stringify({ turned, expected })}`,
      ).toBeGreaterThanOrEqual(expected.details - 0.02);
      expect(
        turned.name,
        `name field after the turn: ${JSON.stringify({ turned, expected })}`,
      ).toBeGreaterThanOrEqual(expected.name - 0.02);
    });
  });
}

/**
 * F-409-6: the focus is handed on at a turn only if it lies in the new-moment row; one the author
 * gave up before (the keyboard closed, a tap on the map) stays where she put it.
 */
test.describe("Turning a phone after the focus has left the new-moment field", () => {
  test.use({ viewport: { width: 800, height: 600 }, hasTouch: true, isMobile: false });

  test("the focus does not jump to the chosen moment", async ({ page }) => {
    const world = await seedExampleWorld(page, { open: false });
    await page.goto(`/?world=${world.id}`);
    await page.getByRole("button", { name: "Figuren", exact: true }).click();
    const strip = page.locator(".timeline-strip");
    const field = strip.getByRole("textbox", { name: "Neuer Zeitpunkt" });
    await field.focus();
    await strip
      .getByRole("button", { name: world.text("moment.t1.title") })
      .evaluate((button) => (button as HTMLButtonElement).click());
    await expect(strip).toHaveClass(/has-moment/);
    await field.evaluate((element) => (element as HTMLElement).blur());
    await page.setViewportSize({ width: 360, height: 640 });
    await expect(field).toBeHidden();
    await page.waitForTimeout(500);
    const active = await page.evaluate(() => document.activeElement?.tagName);
    expect(active, "the focus stays on the page").toBe("BODY");
  });
});

/**
 * The other side of the guard "only at a turn" (critic note 2 of round 3): a window that changes
 * its size without changing its orientation -- the on-screen keyboard coming up -- must not have
 * the strip settled again, or it would fight the browser's own scrolling to the focused field.
 */
test.describe("Resizing a phone without turning it, with a moment chosen", () => {
  test.use({ viewport: { width: 360, height: 600 }, hasTouch: true, isMobile: false });

  test("leaves the strip's scroll position alone", async ({ page }) => {
    const world = await seedExampleWorld(page, { open: false });
    await page.goto(`/?world=${world.id}`);
    await page.getByRole("button", { name: "Figuren", exact: true }).click();
    const strip = page.locator(".timeline-strip");
    await strip.getByRole("button", { name: world.text("moment.t3.title") }).tap();
    await expect(strip).toHaveClass(/has-moment/);
    await page.waitForTimeout(500);
    // At this height the details do not fit, so the choice scrolled the strip to them.
    const settled = await strip.evaluate((s) => s.scrollTop);
    expect(settled, "the choice scrolled the strip to the details").toBeGreaterThan(5);
    // The author scrolls back by hand, then the window shrinks: portrait stays portrait.
    await strip.evaluate((s) => {
      s.scrollTop = 0;
    });
    await page.setViewportSize({ width: 360, height: 560 });
    await page.waitForTimeout(700);
    expect(await strip.evaluate((s) => s.scrollTop), "not settled again").toBe(0);
  });
});

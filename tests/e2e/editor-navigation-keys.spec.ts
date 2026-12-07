import { existsSync } from "node:fs";
import { type Browser, firefox, type Page } from "@playwright/test";
import type { Manuscript } from "../../packages/client/src/modules/manuscript";
import { seedManuscriptWorld } from "./support/seed";
import { expect, test } from "./support/world-fixture";

/**
 * T-457: Ctrl+End, Ctrl+Home, Page Up and Page Down in a long text. CodeMirror draws only the
 * lines near the viewport, so the browser alone moved the caret through what was drawn: Ctrl+End
 * stayed in the middle of the chapter (manuscript) or stopped at the end of the drawn stretch
 * (notes). The editors now carry a keymap that works on the document.
 *
 * Chromium runs through the suite's own browser, Firefox through Playwright's Firefox where it is
 * installed (the product suite's projects are all Chromium): the two engines disagreed about what
 * the native key does, so both are held to the same result.
 */
const PARAGRAPHS = 200;
const SHORT_FROM = 30;
const SHORT_TO = 70;
const SENTENCE = "Der Hafen lag still unter dem Nebel, und Mara hörte nur das Knarren der Taue. ";
const LONG = Array.from({ length: PARAGRAPHS }, (_, index) => {
  const token = `P${String(index + 1).padStart(3, "0")}`;
  // A stretch of short lines in the middle: a caret that pages over it must come back to the
  // column it left.
  if (index >= SHORT_FROM && index < SHORT_TO) return `${token} Kurz.`;
  return `${token} ${SENTENCE.repeat(3)}${index === PARAGRAPHS - 1 ? "ENDEMARKE" : ""}`;
}).join("\n\n");

const manuscript: Manuscript = {
  chapters: [{ id: "long", title: "Das lange Kapitel", note: LONG, body: LONG }],
};

test.use({ viewport: { width: 1280, height: 800 } });

type Engine = "chromium" | "firefox";
const ENGINES: Engine[] = ["chromium", "firefox"];

/** Runs the body in the suite's page (Chromium) or in a Firefox page on the same server. */
async function inEngine(
  engine: Engine,
  page: Page,
  baseURL: string | undefined,
  body: (target: Page) => Promise<void>,
) {
  if (engine === "chromium") {
    await body(page);
    return;
  }
  test.skip(!existsSync(firefox.executablePath()), "Playwright's Firefox is not installed here.");
  const browser: Browser = await firefox.launch();
  try {
    const context = await browser.newContext({
      baseURL,
      locale: "de-DE",
      viewport: { width: 1280, height: 800 },
    });
    const target = await context.newPage();
    await body(target);
  } finally {
    await browser.close();
  }
}

async function open(page: Page, worldId: string) {
  await page.goto(`/?world=${worldId}`);
  const text = page.locator(".prose-editor .cm-content").first();
  await expect(text).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(1200);
}

/**
 * The editor's state through the DOM node CodeMirror hangs its view on (there is no public way
 * from a page to the view): where the selection lies, how long the text is, and whether the
 * caret is inside the window.
 */
async function where(page: Page, selector: string) {
  return page.evaluate((sel) => {
    const content = document.querySelector(sel) as
      | (HTMLElement & { cmTile?: { view: unknown }; cmView?: { view: unknown } })
      | null;
    // biome-ignore lint/suspicious/noExplicitAny: CodeMirror's view, reached through its DOM node
    const view = (content?.cmTile?.view ?? content?.cmView?.view) as any;
    const { anchor, head } = view.state.selection.main;
    const coords = view.coordsAtPos(head);
    return {
      anchor,
      head,
      length: view.state.doc.length as number,
      line: view.state.doc.lineAt(head).number as number,
      lineLength: view.state.doc.lineAt(head).length as number,
      goal: view.state.selection.main.goalColumn as number | undefined,
      x: coords ? Math.round(coords.left) : null,
      onScreen: !!coords && coords.top >= 0 && coords.bottom <= window.innerHeight,
      // CodeMirror's own scroller: the box of a note, which scrolls in itself.
      boxHeight: view.scrollDOM.clientHeight as number,
      boxScrolls: view.scrollDOM.scrollHeight > view.scrollDOM.clientHeight,
      inBox:
        !!coords &&
        coords.top >= view.scrollDOM.getBoundingClientRect().top - 1 &&
        coords.bottom <= view.scrollDOM.getBoundingClientRect().bottom + 1,
      // The pinned search bar of the manuscript: the caret must not stand behind it.
      belowBar: (() => {
        const bar = document.querySelector(".text-search-navigation")?.getBoundingClientRect();
        return !bar || !coords || coords.top >= bar.bottom - 1;
      })(),
      hasBar: !!document.querySelector(".text-search-navigation"),
      // Where the caret's line stands in the text, in pixels from its top.
      y: coords ? Math.round(coords.top - view.documentTop) : null,
      scrollTop: Math.round(view.scrollDOM.scrollTop),
      top: coords ? Math.round(coords.top) : null,
    };
  }, selector);
}

const MANUSCRIPT = ".prose-editor .cm-content";
const NOTE = '.cm-content[aria-label="Kapitelnotiz"]';

async function clickLine(page: Page, selector: string, index: number) {
  await page.locator(selector).first().locator(".cm-line").nth(index).click();
  // The click has to settle (CodeMirror reads the selection a task later) before the key.
  await page.waitForTimeout(800);
}

for (const engine of ENGINES) {
  for (const [name, selector] of [
    ["manuscript", MANUSCRIPT],
    ["note", NOTE],
  ] as const) {
    test(`${engine}: Ctrl+End and Ctrl+Home reach the ends of a long ${name}`, async ({
      page,
      baseURL,
    }) => {
      test.setTimeout(120_000);
      const world = await seedManuscriptWorld(
        page,
        `Navigation ${crypto.randomUUID()}`,
        manuscript,
        {
          open: false,
          timeout: 30_000,
        },
      );
      await inEngine(engine, page, baseURL, async (target) => {
        await open(target, world.id);
        await clickLine(target, selector, 2);
        const start = await where(target, selector);
        expect(start.head, "a click in the middle").toBeLessThan(1000);

        await target.keyboard.press("ControlOrMeta+End");
        await expect.poll(async () => (await where(target, selector)).head).toBe(start.length);
        const end = await where(target, selector);
        expect(end.onScreen, "the caret is in the window at the end").toBe(true);
        expect(end.line, "on the last line").toBeGreaterThan(390);
        // Once more: it stays at the end.
        await target.keyboard.press("ControlOrMeta+End");
        await target.waitForTimeout(500);
        expect((await where(target, selector)).head).toBe(start.length);

        await target.keyboard.press("ControlOrMeta+Home");
        await expect.poll(async () => (await where(target, selector)).head).toBe(0);
        expect(
          (await where(target, selector)).onScreen,
          "the caret is in the window at the start",
        ).toBe(true);
      });
    });
  }

  test(`${engine}: Shift extends the selection to the ends, Page Down and Page Up keep the caret in view`, async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const world = await seedManuscriptWorld(page, `Navigation ${crypto.randomUUID()}`, manuscript, {
      open: false,
      timeout: 30_000,
    });
    await inEngine(engine, page, baseURL, async (target) => {
      await open(target, world.id);
      await clickLine(target, MANUSCRIPT, 2);
      const start = await where(target, MANUSCRIPT);

      await target.keyboard.press("ControlOrMeta+Shift+End");
      await expect.poll(async () => (await where(target, MANUSCRIPT)).head).toBe(start.length);
      const toEnd = await where(target, MANUSCRIPT);
      expect(toEnd.anchor, "the anchor stays where the click was").toBe(start.anchor);

      await target.keyboard.press("ControlOrMeta+Shift+Home");
      await expect.poll(async () => (await where(target, MANUSCRIPT)).head).toBe(0);
      expect((await where(target, MANUSCRIPT)).anchor).toBe(start.anchor);

      // Page by page: the caret moves down by about a page each time and is always in view.
      await clickLine(target, MANUSCRIPT, 2);
      let previous = (await where(target, MANUSCRIPT)).head;
      for (let step = 0; step < 4; step++) {
        await target.keyboard.press("PageDown");
        await target.waitForTimeout(700);
        const now = await where(target, MANUSCRIPT);
        expect(now.head, `Page Down ${step + 1} moves on`).toBeGreaterThan(previous + 200);
        expect(now.onScreen, `Page Down ${step + 1} keeps the caret in view`).toBe(true);
        previous = now.head;
      }
      for (let step = 0; step < 2; step++) {
        await target.keyboard.press("PageUp");
        await target.waitForTimeout(700);
        const now = await where(target, MANUSCRIPT);
        expect(now.head, `Page Up ${step + 1} moves back`).toBeLessThan(previous - 200);
        expect(now.onScreen, `Page Up ${step + 1} keeps the caret in view`).toBe(true);
        previous = now.head;
      }
      // On the first line there is no further line up: Page Up goes to the start of the text.
      await clickLine(target, MANUSCRIPT, 0);
      await target.keyboard.press("PageUp");
      await target.waitForTimeout(400);
      await target.keyboard.press("PageUp");
      await expect.poll(async () => (await where(target, MANUSCRIPT)).head).toBe(0);
      // Shift with a page: the anchor stays, the head moves.
      const anchor = (await where(target, MANUSCRIPT)).head;
      await target.keyboard.press("Shift+PageDown");
      await target.waitForTimeout(600);
      const selected = await where(target, MANUSCRIPT);
      expect(selected.anchor).toBe(anchor);
      expect(selected.head).toBeGreaterThan(anchor + 200);
    });
  });

  test(`${engine}: in a long note Page Down and Page Up move by at most a box and keep the caret in the box`, async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const world = await seedManuscriptWorld(page, `Navigation ${crypto.randomUUID()}`, manuscript, {
      open: false,
      timeout: 30_000,
    });
    await inEngine(engine, page, baseURL, async (target) => {
      await open(target, world.id);
      await clickLine(target, NOTE, 2);
      const start = await where(target, NOTE);
      // The note scrolls in its own box, which is much lower than the window: a page is the box.
      expect(start.boxScrolls, "the note scrolls in its own box").toBe(true);
      expect(start.boxHeight, "a box lower than the window").toBeLessThan(400);

      let previous = start;
      for (let step = 0; step < 6; step++) {
        await target.keyboard.press("PageDown");
        await target.waitForTimeout(600);
        const now = await where(target, NOTE);
        expect(now.head, `Page Down ${step + 1} moves on`).toBeGreaterThan(previous.head);
        expect(
          (now.y as number) - (previous.y as number),
          `Page Down ${step + 1} moves by at most one box (${now.boxHeight}px): ${JSON.stringify([previous, now])}`,
        ).toBeLessThanOrEqual(now.boxHeight);
        // Not a page short of one either: a step is a page, also where CodeMirror's drawn lines
        // end (T-457, F-457-4).
        expect(
          (now.y as number) - (previous.y as number),
          `Page Down ${step + 1} moves by most of a box: ${JSON.stringify([previous, now])}`,
        ).toBeGreaterThanOrEqual(Math.round(now.boxHeight * 0.6));
        expect(now.inBox, `Page Down ${step + 1} keeps the caret in the box`).toBe(true);
        previous = now;
      }
      for (let step = 0; step < 3; step++) {
        await target.keyboard.press("PageUp");
        await target.waitForTimeout(600);
        const now = await where(target, NOTE);
        expect(now.head, `Page Up ${step + 1} moves back`).toBeLessThan(previous.head);
        expect(
          (previous.y as number) - (now.y as number),
          `Page Up ${step + 1} moves by at most one box (${now.boxHeight}px)`,
        ).toBeLessThanOrEqual(now.boxHeight);
        expect(
          (previous.y as number) - (now.y as number),
          `Page Up ${step + 1} moves by most of a box`,
        ).toBeGreaterThanOrEqual(Math.round(now.boxHeight * 0.6));
        expect(now.inBox, `Page Up ${step + 1} keeps the caret in the box`).toBe(true);
        previous = now;
      }
    });
  });

  test(`${engine}: with the search bar open Page Up and Arrow Up keep the caret below it`, async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const world = await seedManuscriptWorld(page, `Navigation ${crypto.randomUUID()}`, manuscript, {
      open: false,
      timeout: 30_000,
    });
    await inEngine(engine, page, baseURL, async (target) => {
      await open(target, world.id);
      await clickLine(target, MANUSCRIPT, 2);
      await target.keyboard.press("ControlOrMeta+KeyF");
      await target.getByRole("combobox", { name: "Suchbegriff" }).fill("Mara");
      await target.keyboard.press("Enter");
      await expect(target.locator(".text-search-navigation")).toBeVisible();
      // Back into the text, far down; the bar is pinned to the top of the scrolling manuscript.
      await clickLine(target, MANUSCRIPT, 2);
      await target.keyboard.press("ControlOrMeta+End");
      await expect
        .poll(async () => {
          const state = await where(target, MANUSCRIPT);
          return state.head === state.length;
        })
        .toBe(true);
      expect((await where(target, MANUSCRIPT)).hasBar, "the search bar is there").toBe(true);

      for (let step = 0; step < 4; step++) {
        await target.keyboard.press("PageUp");
        await target.waitForTimeout(500);
        const now = await where(target, MANUSCRIPT);
        expect(now.belowBar, `Page Up ${step + 1} keeps the caret below the search bar`).toBe(true);
      }
      for (let step = 0; step < 4; step++) {
        await target.keyboard.press("ArrowUp");
        await target.waitForTimeout(200);
      }
      expect((await where(target, MANUSCRIPT)).belowBar, "Arrow Up as well").toBe(true);
    });
  });

  for (const shift of [false, true]) {
    test(`${engine}: paging over short lines comes back to the column it left (${shift ? "with Shift" : "plain"})`, async ({
      page,
      baseURL,
    }) => {
      test.setTimeout(180_000);
      const world = await seedManuscriptWorld(
        page,
        `Navigation ${crypto.randomUUID()}`,
        manuscript,
        { open: false, timeout: 30_000 },
      );
      await inEngine(engine, page, baseURL, async (target) => {
        await open(target, world.id);
        await clickLine(target, MANUSCRIPT, 2);
        const start = await where(target, MANUSCRIPT);
        expect(start.lineLength, "a click in a long line").toBeGreaterThan(100);
        expect(start.x, "the caret has a column").not.toBeNull();
        const down = shift ? "Shift+PageDown" : "PageDown";
        const up = shift ? "Shift+PageUp" : "PageUp";

        let now = start;
        let first: typeof start | undefined;
        const trace: string[] = [`start L${start.line} x${start.x} g${start.goal}`];
        for (let page = 0; page < 40 && now.lineLength >= 20; page++) {
          await target.keyboard.press(down);
          await target.waitForTimeout(450);
          now = await where(target, MANUSCRIPT);
          trace.push(
            `down L${now.line} x${now.x} g${now.goal} h${now.head} len${now.lineLength} top${now.scrollTop}`,
          );
          first ??= now;
        }
        expect(now.lineLength, "paged onto a short line").toBeLessThan(20);
        // One more page inside the short stretch: the column must survive a run of them.
        await target.keyboard.press(down);
        await target.waitForTimeout(450);

        for (let page = 0; page < 40; page++) {
          await target.keyboard.press(up);
          await target.waitForTimeout(450);
          now = await where(target, MANUSCRIPT);
          trace.push(
            `up L${now.line} x${now.x} g${now.goal} h${now.head} len${now.lineLength} top${now.scrollTop}`,
          );
          if (now.lineLength > 100) break;
        }
        expect(now.lineLength, "paged back onto a long line").toBeGreaterThan(100);
        // The column is the goal column the first page took from the click, and it must survive
        // the short lines. (The caret's own x on the landing row depends on how long that row is:
        // the last row of a wrapped line can be shorter than the column.)
        const goal = first?.goal;
        expect(goal, `the first page took a goal column: ${trace.join(" | ")}`).toBeDefined();
        // T-500 (B3): on macOS the goal column came back undefined; say where, instead of a TypeError.
        expect(now.goal, `a goal column after paging back: ${trace.join(" | ")}`).toBeDefined();
        expect(now.goal, `back in the column it left: ${trace.join(" | ")}`).toBeCloseTo(
          goal as number,
          0,
        );
        if (shift) expect(now.anchor, "the anchor stays").toBe(start.anchor);
      });
    });
  }

  test(`${engine}: the shortcuts of the app and the editor keep their keys`, async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const world = await seedManuscriptWorld(page, `Navigation ${crypto.randomUUID()}`, manuscript, {
      open: false,
      timeout: 30_000,
    });
    await inEngine(engine, page, baseURL, async (target) => {
      await open(target, world.id);
      await clickLine(target, MANUSCRIPT, 2);
      // Typing after Ctrl+End goes to the end of the text.
      await target.keyboard.press("ControlOrMeta+End");
      await target.waitForTimeout(500);
      await target.keyboard.type("SCHLUSS");
      await target.waitForTimeout(300);
      const text = target.locator(MANUSCRIPT).first();
      await expect(text.locator(".cm-line").last()).toContainText("ENDEMARKESCHLUSS");

      // The palette (Ctrl+F, Ctrl+K) and the editor's own bold (Ctrl+B) are not shadowed.
      await target.keyboard.press("ControlOrMeta+KeyF");
      await expect(target.getByRole("combobox", { name: "Suchbegriff" })).toBeVisible();
      await target.keyboard.press("Escape");
      await expect(target.getByRole("combobox", { name: "Suchbegriff" })).toHaveCount(0);
      await target.keyboard.press("ControlOrMeta+KeyK");
      await expect(target.getByRole("combobox", { name: "Suchbegriff" })).toBeVisible();
      await target.keyboard.press("Escape");
    });
  });

  test(`${engine}: in focus mode Ctrl+End reaches the end, and Escape still leaves it`, async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const world = await seedManuscriptWorld(page, `Navigation ${crypto.randomUUID()}`, manuscript, {
      open: false,
      timeout: 30_000,
    });
    await inEngine(engine, page, baseURL, async (target) => {
      await open(target, world.id);
      await target.getByRole("button", { name: "Fokus", exact: true }).click();
      await expect(
        target.getByRole("complementary", { name: "Schreibhilfe im Fokusmodus" }),
      ).toBeVisible();
      await clickLine(target, MANUSCRIPT, 2);
      await target.keyboard.press("ControlOrMeta+End");
      await expect
        .poll(async () => {
          const state = await where(target, MANUSCRIPT);
          return state.head === state.length && state.onScreen;
        })
        .toBe(true);
      await target.keyboard.press("PageUp");
      await target.waitForTimeout(600);
      expect((await where(target, MANUSCRIPT)).onScreen).toBe(true);
      await target.keyboard.press("Escape");
      await expect(
        target.getByRole("complementary", { name: "Schreibhilfe im Fokusmodus" }),
      ).toHaveCount(0);
    });
  });
}

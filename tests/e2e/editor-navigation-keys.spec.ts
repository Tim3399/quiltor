import { existsSync } from "node:fs";
import type { EditorView } from "@codemirror/view";
import { type Browser, firefox, type Page } from "@playwright/test";
import type { Manuscript } from "../../packages/client/src/modules/manuscript";
import { seedManuscriptWorld } from "./support/seed";
import { openToolbarOverflow } from "./support/toolbar-overflow";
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
const FOCUS_NOTE = ".note-focus-mode__control .cm-content";

async function clickLine(page: Page, selector: string, index: number) {
  await page.locator(selector).first().locator(".cm-line").nth(index).click();
  // The click has to settle (CodeMirror reads the selection a task later) before the key.
  await page.waitForTimeout(800);
}

const numbered = (index: number) => `P${String(index + 1).padStart(3, "0")}`;
const TALK = [
  "„Kommst du?“, fragte Mara.",
  "„Gleich.“",
  "„Das hast du gestern gesagt.“",
  "Iven schwieg.",
];
/** Short lines have hardly any characters but full height: the texts a page is easily misjudged in. */
const PAGED_TEXTS = {
  "long paragraphs around a run of short lines": LONG,
  "narration between dialogue": Array.from(
    { length: PARAGRAPHS },
    (_, index) => `${numbered(index)} ${index % 6 === 0 ? SENTENCE.repeat(3) : TALK[index % 4]}`,
  ).join("\n\n"),
  "dialogue only": Array.from(
    { length: PARAGRAPHS },
    (_, index) => `${numbered(index)} ${TALK[index % 4]}`,
  ).join("\n\n"),
};

/**
 * Runs of dialogue, short and very tall paragraphs, in an order drawn from a fixed seed: the
 * Critic's text C, where a page landed on a row that was not drawn yet (F-517-4).
 */
function mixedText(seed: number, talk: number, tall: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const talkLines = [
    "„Ja.“",
    "„Nein, niemals.“",
    "Iven schwieg.",
    "„Kommst du?“, fragte Mara.",
    "…",
  ];
  const out: string[] = [];
  while (out.join("\n").length < 45_000 && out.length < 1400) {
    const run = 1 + Math.floor(next() * 30);
    const kind = next();
    for (let index = 0; index < run; index++) {
      if (kind < talk) out.push(talkLines[Math.floor(next() * talkLines.length)] as string, "");
      else if (kind < talk + 0.08) out.push("");
      else if (kind < talk + 0.08 + tall) {
        out.push(SENTENCE.repeat(40 + Math.floor(next() * 40)), "");
        break;
      } else {
        out.push(SENTENCE.repeat(1 + Math.floor(next() * 6)), "");
        if (index > 5) break;
      }
    }
  }
  return out.map((line, index) => (line ? `${index} ${line}` : line)).join("\n");
}

/**
 * One key press in the manuscript or a note, measured in the page: how far the caret went in the
 * text, where it stands now, which text was shown before and after, and every place the
 * window painted that old line at on the way.
 */
async function pressPage(page: Page, key: string, editor: string) {
  await page.evaluate((selector) => {
    const content = document.querySelector(selector) as HTMLElement & {
      cmTile?: { view: unknown };
      cmView?: { view: unknown };
    };
    // biome-ignore lint/suspicious/noExplicitAny: CodeMirror's view, reached through its DOM node
    const view = (content.cmTile?.view ?? content.cmView?.view) as any;
    // The manuscript scrolls in an ancestor, a note in a box of its own.
    const own = view.scrollDOM as HTMLElement;
    const scroller =
      own.scrollHeight > own.clientHeight && getComputedStyle(own).overflowY === "auto"
        ? own
        : (content.closest(".editor-scroll") as HTMLElement);
    // The first and the last row shown, as places in the text: the page may measure rows anew, and
    // then pixels of before and after do not compare. The search bar hides what is behind it.
    const shownText = () => {
      const box = scroller.getBoundingClientRect();
      const bar = scroller === own ? null : document.querySelector(".text-search-navigation");
      const x = content.getBoundingClientRect().left + 1;
      const at = (y: number) => view.posAtCoords({ x, y }, false) as number;
      return {
        first: at(Math.max(box.top, bar?.getBoundingClientRect().bottom ?? box.top) + 2),
        last: at(box.top + scroller.clientHeight - 2),
      };
    };
    const { head, assoc } = view.state.selection.main;
    const caret = view.coordsAtPos(head, assoc || 1);
    const top = view.lineBlockAt(head).top;
    // Where the caret's old line stands in the window, not the scroll position: that one also moves
    // when rows above are measured and the picture stays.
    const picture = () => view.documentTop + view.lineBlockAt(head).top;
    const painted = [picture()];
    Object.assign(window, {
      pressed: {
        view,
        scroller,
        head,
        painted,
        shownText,
        textBefore: shownText(),
        inLine: caret ? caret.top - view.documentTop - top : 0,
      },
    });
    const frame = () => {
      painted.push(picture());
      if (painted.length < 400) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }, editor);
  await page.keyboard.press(key);
  return page.evaluate(async () => {
    // biome-ignore lint/suspicious/noExplicitAny: what the evaluate above left on the window
    const pressed = (window as any).pressed;
    const { view, scroller, head: from, inLine, painted, shownText, textBefore } = pressed;
    const frame = () => new Promise((done) => requestAnimationFrame(done));
    for (let index = 0; index < 5; index++) await frame();
    const { anchor, head, assoc, goalColumn } = view.state.selection.main;
    const caret = view.coordsAtPos(head, assoc || 1);
    const box = scroller.getBoundingClientRect();
    const bar =
      scroller === view.scrollDOM
        ? undefined
        : document.querySelector(".text-search-navigation")?.getBoundingClientRect();
    const startRow = view.coordsAtPos(from, 1);
    const length = view.state.doc.length as number;
    const seen = [...painted] as number[];
    return {
      from,
      anchor: anchor as number,
      head: head as number,
      line: view.state.doc.lineAt(head).number as number,
      goal: goalColumn as number | undefined,
      // Heights above may have been measured by the press: both ends in today's heights.
      moved: Math.round(
        (caret?.top ?? Number.NaN) - view.documentTop - (view.lineBlockAt(from).top + inLine),
      ),
      shown: scroller.clientHeight as number,
      lineHeight: view.defaultLineHeight as number,
      visible:
        !!caret && caret.top >= (bar?.bottom ?? box.top) - 1 && caret.bottom <= box.bottom + 1,
      textBefore: textBefore as { first: number; last: number },
      textAfter: shownText() as { first: number; last: number },
      // The caret's old row, for a press that had to come back to it from a scrolled picture.
      startVisible:
        !!startRow && startRow.bottom > (bar?.bottom ?? box.top) && startRow.top < box.bottom,
      atEdge: head === 0 || head === length,
      painted: seen.map(Math.round),
    };
  });
}

/**
 * What every page has to keep: forward, by at most what is shown, visible, joining up with the text
 * shown before, without a scroll back. `settled` is false for a caret that was scrolled out of the
 * picture: the page starts at the caret, so there it is the caret's old row that stays in view.
 */
async function expectPage(page: Page, key: string, settled = true, editor = MANUSCRIPT) {
  const down = key.endsWith("PageDown");
  const step = await pressPage(page, key, editor);
  const told = `${key} ${JSON.stringify(step)}`;
  const moved = down ? step.moved : -step.moved;
  expect(moved, `at most one screen: ${told}`).toBeLessThanOrEqual(step.shown);
  if (!step.atEdge) {
    expect(moved, `at least one line: ${told}`).toBeGreaterThanOrEqual(step.lineHeight * 0.8);
    // A page is nearly a screen, not a fraction of one.
    expect(moved, `most of a screen: ${told}`).toBeGreaterThanOrEqual(step.shown * 0.6);
  }
  expect(step.visible, `the caret is visible: ${told}`).toBe(true);
  expect(step.goal, `a goal column: ${told}`).toBeDefined();
  if (!settled) expect(step.startVisible, `the row it started from is shown: ${told}`).toBe(true);
  if (settled) {
    // No text between the two pictures that was never shown (F-517-1).
    if (down) {
      expect(step.textAfter.first, `joins the text shown before: ${told}`).toBeLessThanOrEqual(
        step.textBefore.last,
      );
    } else {
      expect(step.textAfter.last, `joins the text shown before: ${told}`).toBeGreaterThanOrEqual(
        step.textBefore.first,
      );
    }
    const turns = step.painted.filter((top, index) => {
      const change = index ? top - (step.painted[index - 1] as number) : 0;
      return down ? change > 2 : change < -2;
    });
    expect(turns, `the picture never moves the other way: ${told}`).toEqual([]);
  }
  return step;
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

  for (const [name, body] of Object.entries(PAGED_TEXTS)) {
    test(`${engine}: every page moves by at most a screen, through ${name}`, async ({
      page,
      baseURL,
    }) => {
      test.setTimeout(240_000);
      const world = await seedManuscriptWorld(
        page,
        `Navigation ${crypto.randomUUID()}`,
        { chapters: [{ id: "long", title: "Das lange Kapitel", note: "", body }] },
        { open: false, timeout: 30_000 },
      );
      await inEngine(engine, page, baseURL, async (target) => {
        await open(target, world.id);
        for (const shift of ["", "Shift+"]) {
          await target.locator(".editor-scroll").evaluate((scroller) => {
            scroller.scrollTop = 0;
          });
          await target.waitForTimeout(300);
          // In the upper part of the screen: the caret's line is out of the drawn text a page on.
          await clickLine(target, MANUSCRIPT, 0);
          let step = await expectPage(target, `${shift}PageDown`);
          const { goal, anchor } = step;
          let presses = 1;
          while (!step.atEdge && presses++ < 80) {
            step = await expectPage(target, `${shift}PageDown`);
            expect(step.goal, "the column stays").toBeCloseTo(goal as number, 0);
            if (shift) expect(step.anchor, "the anchor stays").toBe(anchor);
          }
          expect(step.atEdge, "the last page ends at the end of the text").toBe(true);
          presses = 0;
          do {
            step = await expectPage(target, `${shift}PageUp`);
            expect(step.goal, "the column stays").toBeCloseTo(goal as number, 0);
            if (shift) expect(step.anchor, "the anchor stays").toBe(anchor);
          } while (!step.atEdge && presses++ < 80);
          expect(step.head, "the first page ends at the start of the text").toBe(0);
        }
      });
    });
  }

  test(`${engine}: a page into text not drawn yet, from a caret scrolled away, and after the print preview`, async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(240_000);
    const world = await seedManuscriptWorld(
      page,
      `Navigation ${crypto.randomUUID()}`,
      {
        chapters: [
          {
            id: "long",
            title: "Das lange Kapitel",
            note: "",
            body: PAGED_TEXTS["narration between dialogue"],
          },
        ],
      },
      { open: false, timeout: 30_000 },
    );
    await inEngine(engine, page, baseURL, async (target) => {
      await open(target, world.id);
      await clickLine(target, MANUSCRIPT, 2);
      // Nothing above the end has been drawn yet.
      await target.keyboard.press("ControlOrMeta+End");
      await target.waitForTimeout(500);
      for (let index = 0; index < 5; index++) await expectPage(target, "PageUp");

      // Scrolled far away with the wheel, both ways: the page starts at the caret, not at the
      // picture, so the picture may have to come back first.
      for (const [wheel, key] of [
        [-9000, "PageDown"],
        [9000, "PageUp"],
        [-9000, "PageUp"],
        [9000, "PageDown"],
      ] as const) {
        await target.locator(".editor-scroll").hover();
        await target.mouse.wheel(0, wheel);
        await target.waitForTimeout(600);
        await expectPage(target, key, false);
      }

      // The print preview covers the editor: its page keys are its own, the caret stays.
      const before = await where(target, MANUSCRIPT);
      await openToolbarOverflow(target, "Manuskript", "Druckansicht");
      await expect(target.locator(".print-document")).toHaveAttribute("data-book-ready", "true", {
        timeout: 60_000,
      });
      await target.keyboard.press("PageDown");
      await target.keyboard.press("PageUp");
      await openToolbarOverflow(target, "Manuskript", "Druckansicht");
      await expect(target.locator(MANUSCRIPT).first()).toBeVisible();
      await target.waitForTimeout(600);
      expect((await where(target, MANUSCRIPT)).head, "the preview left the caret").toBe(
        before.head,
      );
      await expect(target.locator(MANUSCRIPT).first()).toBeFocused();
      await expectPage(target, "PageDown", false);
      await expectPage(target, "PageDown");
    });
  });

  // From the end upwards every row is met for the first time, so its height is only a guess until
  // it is drawn: that is where a page used to leave text out (F-517-1).
  for (const [name, body] of Object.entries(PAGED_TEXTS)) {
    for (const [place, editor, presses] of [
      ["manuscript", MANUSCRIPT, 80],
      ["note box", NOTE, 30],
      ["note in focus mode", FOCUS_NOTE, 30],
    ] as const) {
      test(`${engine}: ${place}: from the end every Page Up joins the picture before, through ${name}`, async ({
        page,
        baseURL,
      }) => {
        test.setTimeout(240_000);
        const world = await seedManuscriptWorld(
          page,
          `Navigation ${crypto.randomUUID()}`,
          { chapters: [{ id: "long", title: "Das lange Kapitel", note: body, body }] },
          { open: false, timeout: 30_000 },
        );
        await inEngine(engine, page, baseURL, async (target) => {
          // Without a selection, with one that grows, and with one that shrinks as the caret
          // comes back towards its anchor.
          for (const [end, shift] of [
            ["ControlOrMeta+End", ""],
            ["ControlOrMeta+End", "Shift+"],
            ["Shift+ControlOrMeta+End", "Shift+"],
          ]) {
            // A fresh page has measured nothing but its top.
            await open(target, world.id);
            if (editor === FOCUS_NOTE) {
              await target.getByRole("button", { name: "Notiz im Fokus öffnen" }).first().click();
              await expect(target.locator(editor).first()).toBeVisible();
            }
            await clickLine(target, editor, 0);
            await target.keyboard.press(end as string);
            await target.waitForTimeout(500);
            for (let press = 0; press < presses; press++) {
              if ((await expectPage(target, `${shift}PageUp`, true, editor)).atEdge) break;
            }
            for (let press = 0; press < 5; press++) {
              if ((await expectPage(target, `${shift}PageDown`, true, editor)).atEdge) break;
            }
          }
        });
      });
    }
  }

  test(`${engine}: with the search bar open every page joins the picture before`, async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(240_000);
    const world = await seedManuscriptWorld(page, `Navigation ${crypto.randomUUID()}`, manuscript, {
      open: false,
      timeout: 30_000,
    });
    await inEngine(engine, page, baseURL, async (target) => {
      // The bar takes most where the window is small (F-517-2).
      await target.setViewportSize({ width: 640, height: 800 });
      await open(target, world.id);
      await clickLine(target, MANUSCRIPT, 2);
      await target.keyboard.press("ControlOrMeta+KeyF");
      await target.getByRole("combobox", { name: "Suchbegriff" }).fill("Mara");
      await target.keyboard.press("Enter");
      await expect(target.locator(".text-search-navigation")).toBeVisible();
      await clickLine(target, MANUSCRIPT, 2);
      for (let index = 0; index < 15; index++) await expectPage(target, "PageDown");
      for (let index = 0; index < 12; index++) await expectPage(target, "PageUp");
    });
  });

  // CodeMirror's vertical move reaches a little past the distance asked for; at the edge of the
  // drawn lines that lands on a row whose height is only guessed, and the page went over the
  // picture: 336px of 277 in Firefox, 124px under the search bar in Chromium (F-517-4).
  test(`${engine}: a page never lands past the drawn lines, through tall and short paragraphs`, async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(240_000);
    const world = await seedManuscriptWorld(
      page,
      `Navigation ${crypto.randomUUID()}`,
      { chapters: [{ id: "mixed", title: "Gemischt", note: "", body: mixedText(33, 0.3, 0.3) }] },
      { open: false, timeout: 30_000 },
    );
    await inEngine(engine, page, baseURL, async (target) => {
      await target.setViewportSize({ width: 1100, height: 400 });
      await open(target, world.id);
      await clickLine(target, MANUSCRIPT, 0);
      await target.keyboard.press("ControlOrMeta+End");
      await target.waitForTimeout(700);
      for (let index = 0; index < 22; index++) await expectPage(target, "PageUp");
      for (let index = 0; index < 10; index++) await expectPage(target, "Shift+PageUp");

      await target.setViewportSize({ width: 1280, height: 800 });
      await open(target, world.id);
      await clickLine(target, MANUSCRIPT, 2);
      await target.keyboard.press("ControlOrMeta+KeyF");
      await target.getByRole("combobox", { name: "Suchbegriff" }).fill("Mara");
      await target.keyboard.press("Enter");
      await expect(target.locator(".text-search-navigation")).toBeVisible();
      await target.waitForTimeout(900);
      // The caret in the middle of what the bar leaves free, as a click puts it there.
      await target.evaluate((selector) => {
        const content = document.querySelector(selector) as HTMLElement & {
          cmTile?: { view: EditorView };
          cmView?: { view: EditorView };
        };
        const view = (content.cmTile?.view ?? content.cmView?.view) as EditorView;
        const scroller = document.querySelector(".editor-scroll") as HTMLElement;
        const box = scroller.getBoundingClientRect();
        const top =
          document.querySelector(".text-search-navigation")?.getBoundingClientRect().bottom ??
          box.top;
        const bottom = box.top + scroller.clientHeight;
        const left = view.contentDOM.getBoundingClientRect();
        const anchor = view.posAtCoords(
          { x: left.left + 1 + 0.565 * (left.width - 2), y: top + 20 + 0.5 * (bottom - top - 40) },
          false,
        );
        view.focus();
        view.dispatch({ selection: { anchor } });
      }, MANUSCRIPT);
      await target.waitForTimeout(500);
      for (let index = 0; index < 15; index++) await expectPage(target, "PageDown");
      for (let index = 0; index < 12; index++) await expectPage(target, "PageUp");
    });
  });

  test(`${engine}: pages within one paragraph taller than the screen, and back over a selection`, async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(240_000);
    const body = [numbered(0), SENTENCE.repeat(120), ...Array(40).fill(TALK[1])].join("\n\n");
    const world = await seedManuscriptWorld(
      page,
      `Navigation ${crypto.randomUUID()}`,
      { chapters: [{ id: "long", title: "Das lange Kapitel", note: "", body }] },
      { open: false, timeout: 30_000 },
    );
    await inEngine(engine, page, baseURL, async (target) => {
      await open(target, world.id);
      await clickLine(target, MANUSCRIPT, 0);
      for (let index = 0; index < 5; index++) await expectPage(target, "PageDown");
      // The selection grows and shrinks again: the caret is followed, not the anchor.
      for (let index = 0; index < 3; index++) await expectPage(target, "Shift+PageDown");
      for (let index = 0; index < 5; index++) await expectPage(target, "Shift+PageUp");
      for (let index = 0; index < 2; index++) await expectPage(target, "PageUp");
    });
  });

  test(`${engine}: on a narrow screen every page moves by at most a screen`, async ({
    page,
    baseURL,
  }) => {
    test.setTimeout(240_000);
    const world = await seedManuscriptWorld(page, `Navigation ${crypto.randomUUID()}`, manuscript, {
      open: false,
      timeout: 30_000,
    });
    await inEngine(engine, page, baseURL, async (target) => {
      await target.setViewportSize({ width: 390, height: 844 });
      await open(target, world.id);
      await clickLine(target, MANUSCRIPT, 0);
      for (let index = 0; index < 25; index++) await expectPage(target, "PageDown");
      for (let index = 0; index < 25; index++) await expectPage(target, "PageUp");
    });
  });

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

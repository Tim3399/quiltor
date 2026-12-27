import type { Locator, Page } from "@playwright/test";
import { mockRequiredWorldDocuments } from "./support/application-api";
import { returnToWorldSelection } from "./support/interface";
import { createTestWorld, expect, test } from "./support/world-fixture";

const longMiddleChapter = [
  ...Array.from(
    { length: 70 },
    (_, index) =>
      `Absatz ${index + 1}: Der Wind strich durch die hohen Baeume und trug den Duft des Regens ins Tal.`,
  ),
  "Am Ende wartet der Zielpunkt.",
].join("\n");

const manuscript = {
  chapters: [
    { id: "c1", title: "Erstes Kapitel", body: "Der Anfang bleibt ruhig.", note: "" },
    { id: "c2", title: "Zweites Kapitel", body: longMiddleChapter, note: "" },
    {
      id: "c3",
      title: "Drittes Kapitel",
      body: "Hinter dem Huegel stand die Sternwarte unter einem klaren Himmel.",
      note: "",
    },
  ],
};

test.beforeEach(async ({ page }) => {
  await mockRequiredWorldDocuments(page, {
    manuscript,
    storyWorld: { nodes: [], edges: [] },
  });
});

async function openWorld(page: Page, title: string) {
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, title);
  await page.goto(`/?world=${world.id}`);
  await page.getByRole("toolbar", { name: "Manuskript" }).waitFor();
}

async function selectChapter(page: Page, chapter: number, title: string) {
  const binder = page.getByRole("complementary", { name: "Kapitel" });
  if (!(await binder.isVisible())) {
    await page.getByRole("button", { name: "Kapitelnavigation öffnen" }).click();
  }
  await binder.getByRole("button", { name: new RegExp(`^${chapter} ${title} `) }).click();
  await expect(page.getByLabel("Kapiteltitel")).toHaveValue(title);
}

async function editorText(editor: Locator) {
  return (await editor.locator(".cm-line").allInnerTexts()).join("\n");
}

async function settleEditorScroll(scroller: Locator, ratio: number) {
  return scroller.evaluate(async (element, targetRatio) => {
    element.scrollTop = Math.round((element.scrollHeight - element.clientHeight) * targetRatio);
    element.dispatchEvent(new Event("scroll"));

    let previousGeometry = "";
    let stableFrames = 0;
    for (let frame = 0; frame < 8 && stableFrames < 2; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const geometry = `${element.scrollTop}:${element.scrollHeight}:${element.clientHeight}`;
      stableFrames = geometry === previousGeometry ? stableFrames + 1 : 0;
      previousGeometry = geometry;
    }
    if (stableFrames < 2) throw new Error("Editor scroll geometry did not settle within 8 frames");

    // Capture the viewport that actually exists after CodeMirror's virtual layout settles.
    element.dispatchEvent(new Event("scroll"));
    return element.scrollTop;
  }, ratio);
}

async function selectionOffsets(editor: Locator) {
  return editor.evaluate((root) => {
    const selection = document.getSelection();
    if (
      !selection?.anchorNode ||
      !selection.focusNode ||
      !root.contains(selection.anchorNode) ||
      !root.contains(selection.focusNode)
    ) {
      return null;
    }
    const offsetTo = (node: Node, offset: number) => {
      const range = document.createRange();
      range.selectNodeContents(root);
      range.setEnd(node, offset);
      return range.toString().length;
    };
    return {
      anchor: offsetTo(selection.anchorNode, selection.anchorOffset),
      head: offsetTo(selection.focusNode, selection.focusOffset),
      text: selection.toString(),
    };
  });
}

async function establishKeyboardSelection(
  root: Locator,
  expected: { anchor: number; head: number; text: string },
  setup: () => Promise<void>,
) {
  await setup();
  await expect.poll(() => selectionOffsets(root)).toEqual(expected);
  return expected;
}

/**
 * The line at the top edge of the editor viewport and how far that edge lies into it. A
 * remounted editor estimates the lines it has not measured, so the same view can sit at a
 * different scrollTop; what the author sees is the line (T-149b).
 */
async function viewportTopLine(scroller: Locator) {
  return scroller.evaluate((element) => {
    const edge = element.getBoundingClientRect().top;
    for (const line of element.querySelectorAll<HTMLElement>(".cm-line")) {
      const box = line.getBoundingClientRect();
      if (box.bottom > edge) {
        return {
          text: line.textContent,
          // Unrounded geometry, reported only when the restored offset misses (T-149c).
          geometry: {
            rawOffset: edge - box.top,
            lineHeight: box.height,
            scrollTop: element.scrollTop,
            devicePixelRatio: window.devicePixelRatio,
          },
        };
      }
    }
    return null;
  });
}

/**
 * The editor draws only the lines near the view and estimates the height of the others, so its
 * end moves down while they are measured: one jump can stop short of the last line.
 */
async function scrollToLastLine(scroller: Locator, lastLine: Locator) {
  await expect(async () => {
    await scroller.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await expect(lastLine).toBeInViewport({ timeout: 500 });
  }).toPass({ timeout: 15_000 });
}

async function pressRepeatedly(page: Page, key: string, count: number) {
  for (let index = 0; index < count; index += 1) {
    await page.keyboard.press(key, { delay: 20 });
  }
}

const lineStartKey = process.platform === "darwin" ? "Meta+ArrowLeft" : "Home";
const lineEndKey = process.platform === "darwin" ? "Meta+ArrowRight" : "End";

async function switchWorkspace(page: Page, name: "Text" | "Figuren" | "Storyboard") {
  await page.getByRole("button", { name, exact: true }).click();
  if (name === "Text") {
    await page.getByRole("toolbar", { name: "Manuskript" }).waitFor();
  } else if (name === "Figuren") {
    await expect(page.getByLabel("Figuren und Beziehungen")).toBeVisible();
  } else {
    await page.getByRole("toolbar", { name: "Storyboard-Werkzeuge" }).waitFor();
  }
}

async function openChapterDetails(page: Page) {
  const details = page.getByRole("button", { name: "Details", exact: true });
  if ((await details.getAttribute("aria-pressed")) !== "true") await details.click();
  await expect(page.getByLabel("Kapitelnotiz")).toBeVisible();
}

async function closeModalChapterDetails(page: Page) {
  const details = page.getByRole("dialog", { name: "Details" });
  if (await details.isVisible()) {
    await details.getByRole("button", { name: "Details schließen" }).click();
  }
}

async function expectReturnToTextRestoresSession(page: Page, scrollRatio: number) {
  await openWorld(page, "Editor-Sitzung Cursor");
  const nextChapter = page.getByRole("button", {
    name: /^Nächstes Kapitel: Zweites Kapitel/,
  });
  await nextChapter.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Kapiteltitel")).toHaveValue("Zweites Kapitel");
  await openChapterDetails(page);
  await closeModalChapterDetails(page);

  const editor = page.getByLabel("Kapiteltext");
  const scroller = page.locator(".editor-scroll");
  const lastLine = editor.locator(".cm-line").filter({ hasText: "Am Ende wartet der Zielpunkt." });
  await scrollToLastLine(scroller, lastLine);
  const caretOffset = "Am Ende wartet der Zielpunkt.".length - "punkt.".length;
  const caret = await establishKeyboardSelection(
    lastLine,
    { anchor: caretOffset, head: caretOffset, text: "" },
    async () => {
      await lastLine.click();
      await page.keyboard.press(lineEndKey);
      await pressRepeatedly(page, "ArrowLeft", "punkt.".length);
    },
  );
  expect(caret).toEqual({ anchor: caretOffset, head: caretOffset, text: "" });
  await page.keyboard.type("X");
  await expect.poll(() => editorText(editor)).toContain("Am Ende wartet der ZielXpunkt.");

  const savedScrollTop = await settleEditorScroll(scroller, scrollRatio);
  expect(savedScrollTop).toBeGreaterThan(0);
  const savedTopLine = await viewportTopLine(scroller);
  expect(savedTopLine?.text).toMatch(/^Absatz \d+:/);

  await switchWorkspace(page, "Figuren");
  await switchWorkspace(page, "Storyboard");
  await switchWorkspace(page, "Text");

  await expect(page.getByLabel("Kapiteltitel")).toHaveValue("Zweites Kapitel");
  await expect(editor).toBeFocused();
  // Within two pixels of the unrounded offset. The restore settles once scrollTop is within a
  // pixel of its target (holdScrollUntilStable), and scrollTop itself snaps to whole pixels,
  // so up to 1.5 px is by design; line tops add a fraction (macOS regular: 1.64 px, T-149c).
  // A real miss is a line or half a line, 31 px and more, and stays red.
  await expect
    .poll(async () => {
      const restored = await viewportTopLine(scroller);
      const offsetWithinTwoPixels =
        Math.abs(
          (restored?.geometry.rawOffset ?? Number.NaN) - (savedTopLine?.geometry.rawOffset ?? 0),
        ) <= 2;
      return {
        text: restored?.text,
        offsetWithinTwoPixels,
        // toEqual ignores an undefined property, so this shows up only in a failing diff.
        geometry: offsetWithinTwoPixels
          ? undefined
          : { saved: savedTopLine?.geometry, restored: restored?.geometry },
      };
    })
    .toEqual({ text: savedTopLine?.text, offsetWithinTwoPixels: true });

  await page.keyboard.type("Y");
  await scrollToLastLine(
    scroller,
    editor.locator(".cm-line").filter({ hasText: "Am Ende wartet der ZielXYpunkt." }),
  );
  await openChapterDetails(page);
}

test("Returning to Text restores the edited chapter, cursor, scroll and input focus", async ({
  page,
}) => {
  await expectReturnToTextRestoresSession(page, 0.58);
});

test("Returning to Text restores the scrolled line when the remounted editor underestimates the lines above it", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "The height estimate is a property of the editor, covered in the wide viewport.",
  );
  // Wide glyphs wrap more often than CodeMirror's per-character estimate assumes, so after the
  // remount the scrollable height is too short for a target near the end. That is the macOS
  // failure (T-149b: held at 3455 for 3622), reproduced with any font.
  await mockRequiredWorldDocuments(page, {
    manuscript: {
      chapters: manuscript.chapters.map((chapter) =>
        chapter.id === "c2"
          ? {
              ...chapter,
              body: chapter.body
                .split("\n")
                .map((line, index) =>
                  index >= 15 && index < 40
                    ? `Absatz ${index + 1}: ${"WMWMWMWMWM ".repeat(9)}`
                    : line,
                )
                .join("\n"),
            }
          : chapter,
      ),
    },
    storyWorld: { nodes: [], edges: [] },
  });
  await expectReturnToTextRestoresSession(page, 0.99);
});

test("Returning to Text restores a reversed selection for exact replacement", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "Selection direction is independent of viewport and covered in the wide editor.",
  );
  await openWorld(page, "Editor-Sitzung Auswahl");
  await selectChapter(page, 1, "Erstes Kapitel");

  const editor = page.getByLabel("Kapiteltext");
  const firstLine = editor.locator(".cm-line").first();
  const reversed = await establishKeyboardSelection(
    editor,
    { anchor: 10, head: 4, text: "Anfang" },
    async () => {
      await firstLine.click();
      await page.keyboard.press(lineStartKey);
      await pressRepeatedly(page, "ArrowRight", "Der Anfang".length);
      await expect
        .poll(() => selectionOffsets(editor))
        .toEqual({
          anchor: 10,
          head: 10,
          text: "",
        });
      await page.keyboard.down("Shift");
      try {
        for (let index = 0; index < "Anfang".length; index += 1) {
          await page.keyboard.press("ArrowLeft", { delay: 20 });
          const head = 9 - index;
          await expect
            .poll(() => selectionOffsets(editor))
            .toEqual({
              anchor: 10,
              head,
              text: "Der Anfang".slice(head),
            });
        }
      } finally {
        await page.keyboard.up("Shift");
      }
    },
  );
  expect(reversed).toEqual({ anchor: 10, head: 4, text: "Anfang" });

  await switchWorkspace(page, "Figuren");
  await switchWorkspace(page, "Text");

  await expect(editor).toBeFocused();
  await expect.poll(() => selectionOffsets(editor)).toEqual(reversed);
  await page.keyboard.type("Beginn");
  await expect.poll(() => editorText(editor)).toBe("Der Beginn bleibt ruhig.");
});

test("Explicit search navigation overrides a snapshot without leaving a stale chapter target", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "Target consumption is viewport-independent and covered with the visible wide binder.",
  );
  await openWorld(page, "Editor-Sitzung Navigation");
  await selectChapter(page, 2, "Zweites Kapitel");

  const editor = page.getByLabel("Kapiteltext");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  await switchWorkspace(page, "Figuren");

  await page.keyboard.press("Control+KeyF");
  const palette = page.getByRole("dialog", { name: "Suchen & Befehle" });
  await palette.getByLabel("Suchbegriff").fill("Sternwarte");
  await palette.getByRole("option", { name: /Drittes Kapitel/ }).click();

  await expect(page.getByLabel("Kapiteltitel")).toHaveValue("Drittes Kapitel");
  await expect(editor.locator(".text-search-match.is-active")).toHaveText("Sternwarte");

  await selectChapter(page, 1, "Erstes Kapitel");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  await switchWorkspace(page, "Figuren");
  await switchWorkspace(page, "Text");

  await expect(page.getByLabel("Kapiteltitel")).toHaveValue("Erstes Kapitel");
  await expect(editor).toBeFocused();
  await page.keyboard.type("X");
  await expect.poll(() => editorText(editor)).toBe("Der Anfang bleibt ruhig.X");
});

test("Editor session state does not cross worlds with matching chapter IDs", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "World-keyed in-memory state is viewport-independent and covered in the wide editor.",
  );
  // world: reads no world content, an empty world is enough.
  const firstWorld = await createTestWorld(page, `Editor-Sitzung Welt A ${crypto.randomUUID()}`);
  const secondWorldTitle = `Editor-Sitzung Welt B ${crypto.randomUUID()}`;
  // world: a second world, picked by its exact title.
  await createTestWorld(page, secondWorldTitle);
  await page.goto(`/?world=${firstWorld.id}`);
  await page.getByRole("toolbar", { name: "Manuskript" }).waitFor();
  await selectChapter(page, 2, "Zweites Kapitel");
  const editor = page.getByLabel("Kapiteltext");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  await switchWorkspace(page, "Figuren");

  await returnToWorldSelection(page);
  await page
    .getByRole("button", { name: `${secondWorldTitle} – Welt öffnen`, exact: true })
    .click();
  await switchWorkspace(page, "Text");
  await expect(page.getByRole("banner")).toContainText(secondWorldTitle);
  await expect(page.getByLabel("Kapiteltitel")).toHaveValue("Erstes Kapitel");
});

test("Editor session state does not survive a page reload", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name !== "wide",
    "In-memory lifetime is viewport-independent and covered in the wide editor.",
  );
  await openWorld(page, "Editor-Sitzung Neuladen");
  await selectChapter(page, 3, "Drittes Kapitel");
  const editor = page.getByLabel("Kapiteltext");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  await switchWorkspace(page, "Figuren");
  await page.reload();

  await page.getByRole("toolbar", { name: "Manuskript" }).waitFor();
  await expect(page.getByLabel("Kapiteltitel")).toHaveValue("Erstes Kapitel");
});

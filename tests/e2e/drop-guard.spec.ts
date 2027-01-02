import { writeFile } from "node:fs/promises";
import type { Locator, Page, TestInfo } from "@playwright/test";
import { seedExampleWorld } from "./support/example-world";
import { openToolbarOverflow } from "./support/toolbar-overflow";
import { expect, test } from "./support/world-fixture";

const NOTE = "Eine Notiz.";

/** Drops through the browser itself: an event made in the page never opens anything (T-277). */
async function drop(page: Page, place: Locator, data: { items: object[]; files?: string[] }) {
  const box = await place.boundingBox();
  if (!box) throw new Error("The place to drop on is not shown.");
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const client = await page.context().newCDPSession(page);
  for (const type of ["dragEnter", "dragOver", "drop"] as const)
    await client.send("Input.dispatchDragEvent", {
      type,
      ...at,
      data: { ...data, dragOperationsMask: 1 } as never,
    });
}

async function textFile(testInfo: TestInfo) {
  const file = testInfo.outputPath("Notiz.txt");
  await writeFile(file, NOTE);
  return { items: [], files: [file] };
}

/** Says later whether the page is still the one it was, and the only one: Chromium opens a dropped
 * link in a new tab, other web views in place of the page. */
async function markPage(page: Page) {
  const address = page.url();
  await page.evaluate(() => {
    (window as unknown as { samePage: boolean }).samePage = true;
  });
  return async () => {
    // A page that gives way does so in a moment; nothing tells that it will not.
    await page.waitForTimeout(1_000);
    expect(page.url()).toBe(address);
    expect(await page.evaluate(() => "samePage" in window)).toBe(true);
    expect(page.context().pages()).toHaveLength(1);
  };
}

test("a link or a file dropped on the page does not take the app's place", async ({
  page,
}, testInfo) => {
  await seedExampleWorld(page);
  const staysTheSame = await markPage(page);
  const link = { mimeType: "text/uri-list", data: new URL("/api/version", page.url()).href };
  for (const data of [{ items: [link] }, await textFile(testInfo)]) {
    await drop(page, page.getByRole("banner"), data);
    await staysTheSame();
  }
});

test("a text file dropped on an open chapter goes into its text, a file field takes its file", async ({
  page,
}, testInfo) => {
  await seedExampleWorld(page);
  const staysTheSame = await markPage(page);
  const editor = page.getByLabel("Kapiteltext");
  await expect(editor).not.toContainText(NOTE);
  await drop(page, editor.locator(".cm-line").first(), await textFile(testInfo));
  await expect(editor).toContainText(NOTE);
  await staysTheSame();

  await page.evaluate(() => {
    const field = Object.assign(document.createElement("input"), { type: "file", id: "field" });
    field.style.cssText = "position: fixed; inset: 0 auto auto 0; z-index: 9999";
    document.body.append(field);
  });
  const field = page.locator("#field");
  await drop(page, field, await textFile(testInfo));
  await expect(field).toHaveValue(/Notiz\.txt$/);
  await staysTheSame();
});

test("a file dropped on an earlier version of a chapter does not take the app's place", async ({
  page,
}, testInfo) => {
  const text = (body: string) => ({ available: true, exists: true, text: body, marks: [] });
  await page.route("**/api/history*", (route) =>
    route.fulfill({
      json: {
        ok: true,
        commits: [
          { hash: "neu", shortHash: "neu", date: "10.09.2026 12:00", subject: "Fassung neu" },
        ],
      },
    }),
  );
  await page.route("**/api/history/chapter-comparison*", (route) =>
    route.fulfill({
      json: {
        ok: true,
        selected: text("Der junge Baum."),
        previous: text("Der sehr alte Baum."),
      },
    }),
  );
  await seedExampleWorld(page);
  await openToolbarOverflow(page, "Manuskript", "Versionen");
  const editor = page.getByLabel("Kapiteltext");
  const removed = editor.locator(".version-diff-removed").first();
  await expect(removed).toBeVisible();
  await expect(editor).toHaveAttribute("contenteditable", "false");
  const staysTheSame = await markPage(page);
  for (const place of [removed, editor.locator(".version-diff-added").first(), editor]) {
    await drop(page, place, await textFile(testInfo));
    await staysTheSame();
  }
  await expect(editor).not.toContainText(NOTE);
});

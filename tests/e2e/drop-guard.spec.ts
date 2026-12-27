import { writeFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { seedExampleWorld } from "./support/example-world";
import { expect, test } from "./support/world-fixture";

/** Drops through the browser itself: an event made in the page never opens anything (T-277). */
async function drop(page: Page, data: { items: object[]; files?: string[] }) {
  const box = await page.getByRole("banner").boundingBox();
  if (!box) throw new Error("The app shows no header.");
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const client = await page.context().newCDPSession(page);
  for (const type of ["dragEnter", "dragOver", "drop"] as const)
    await client.send("Input.dispatchDragEvent", {
      type,
      ...at,
      data: { ...data, dragOperationsMask: 1 } as never,
    });
}

test("a link or a file dropped on the page does not take the app's place", async ({
  page,
}, testInfo) => {
  await seedExampleWorld(page);
  const address = page.url();
  await page.evaluate(() => {
    (window as unknown as { samePage: boolean }).samePage = true;
  });
  const file = testInfo.outputPath("Notiz.txt");
  await writeFile(file, "Eine Notiz.");
  const link = { mimeType: "text/uri-list", data: new URL("/api/version", address).href };
  for (const data of [{ items: [link] }, { items: [], files: [file] }]) {
    await drop(page, data);
    // A page that gives way does so in a moment; nothing tells that it will not.
    await page.waitForTimeout(1_000);
    expect(page.url()).toBe(address);
    expect(await page.evaluate(() => "samePage" in window)).toBe(true);
  }
});

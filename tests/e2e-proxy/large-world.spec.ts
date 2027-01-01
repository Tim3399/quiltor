import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { revisionFromEtag } from "../e2e/support/etag";
import { seedExampleWorld } from "../e2e/support/example-world";
import { putVersioned } from "../e2e/support/seed";
import { expect, registerTestWorld, test } from "../e2e/support/world-fixture";
import { buildExampleWorld } from "../world/index.mjs";

/*
 * A book of novel length behind a proxy that compresses (T-339). The proxy rewrites the ETag of
 * every document it compresses (T-322), and it only compresses what is long enough, so neither
 * the small test worlds nor a server without a proxy ever showed it.
 */

const editor = (page: Page) => page.getByRole("textbox", { name: "Kapiteltext" });
const seedLarge = (page: Page) => seedExampleWorld(page, { include: ["base", "large"] });

/** Types at the end of the open chapter and returns the status its save was answered with. */
async function typeAndSave(page: Page, text: string): Promise<number> {
  const saved = page.waitForResponse(
    (response) =>
      response.url().includes("/api/manuscript?") && response.request().method() === "PUT",
  );
  await editor(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(text);
  return (await saved).status();
}

test("the large world opens compressed, saves twice and is there after a reload", async ({
  page,
}) => {
  const loaded = page.waitForResponse(
    (response) =>
      response.url().includes("/api/manuscript?") && response.request().method() === "GET",
  );
  const world = await seedLarge(page);
  const headers = (await loaded).headers();
  // Without these two the run would prove nothing about a compressing proxy.
  expect(headers["content-encoding"]).toMatch(/^(zstd|gzip)$/);
  expect(headers.etag).not.toMatch(/^"\d+"$/);

  expect(await typeAndSave(page, " Eins.")).toBe(200);
  expect(await typeAndSave(page, " Zwei.")).toBe(200);
  await page.reload();
  await expect(editor(page)).toContainText("Eins. Zwei.");
  const stored = await page.request.get(`/api/manuscript?world=${world.id}`);
  expect((await stored.json()).payload.chapters.length).toBeGreaterThan(28);
});

test("a save over another device's version is refused as a conflict", async ({ page }) => {
  const world = await seedLarge(page);
  const path = `/api/manuscript?world=${world.id}`;
  const current = await page.request.get(path);
  const { payload } = await current.json();
  const before = revisionFromEtag(current.headers().etag);
  payload.chapters[0].body += " Vom anderen Gerät.";
  await putVersioned(page, path, (revision) => ({
    contract: "quiltor.manuscript",
    version: 1,
    revision,
    payload,
  }));
  expect(await typeAndSave(page, " Von hier.")).toBe(409);
  const after = await page.request.get(path);
  expect(revisionFromEtag(after.headers().etag)).toBe(before + 1);
  expect((await after.json()).payload.chapters[0].body).toContain("Vom anderen Gerät.");
});

test("the example world opens and a large Word file is imported", async ({ page }) => {
  await page.goto("/");
  const opened = page.waitForResponse((response) => response.url().endsWith("open-example"));
  await page.getByRole("button", { name: "Hilfe", exact: true }).click();
  await page.getByRole("menuitem", { name: "Beispielwelt öffnen" }).click();
  registerTestWorld(page, (await (await opened).json()).world.id);
  await expect(editor(page)).toBeVisible();

  await page.goto("/");
  await page.getByRole("button", { name: "Importieren", exact: true }).click();
  await page.getByRole("button", { name: "Manuskript", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Manuskript importieren", exact: true });
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "Grosser Roman.docx",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    buffer: await readFile(
      new URL("../fixtures/manuscript-import/large-novel.de.docx", import.meta.url),
    ),
  });
  const imported = page.waitForResponse((response) =>
    response.url().endsWith("/api/manuscript-import/v2/import"),
  );
  await dialog.getByRole("button", { name: "Als neues Projekt importieren", exact: true }).click();
  const response = await imported;
  expect(response.status()).toBe(201);
  registerTestWorld(page, (await response.json()).world.id);
});

test("PDF, DOCX, EPUB and Markdown of the example and the large world arrive", async ({
  baseURL,
}, testInfo) => {
  // The version stage's own tool (T-364): every export over the proxy, with the real renderer.
  test.setTimeout(600_000);
  const worlds = { sample: ["base"], large: ["base", "large"] } as const;
  const files: string[] = [];
  for (const [name, include] of Object.entries(worlds)) {
    const file = testInfo.outputPath(`${name}.json`);
    await writeFile(file, JSON.stringify(buildExampleWorld("de", { include })));
    files.push("--world", `${name}=${file}`);
  }
  const out = testInfo.outputPath("exports.json");
  const script = ["tools/release/stage-exports.mjs", "--base-url", baseURL ?? "", "--out", out];
  const log = await new Promise<string>((resolve) => {
    execFile(process.execPath, [...script, ...files], (_error, stdout, stderr) =>
      resolve(stdout + stderr),
    );
  });
  console.log(log);
  const report = JSON.parse(await readFile(out, "utf8"));
  for (const world of report.worlds) {
    for (const result of world.results) {
      expect(result, `${world.name} ${result.label}`).toMatchObject({ ok: true });
      // The home proxy gives up after 90 seconds.
      expect(result.seconds, `${world.name} ${result.label}`).toBeLessThan(90);
    }
  }
});

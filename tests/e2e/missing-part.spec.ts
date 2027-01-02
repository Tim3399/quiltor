import type { Page } from "@playwright/test";
import type { Manuscript } from "../../packages/client/src/modules/manuscript";
import { seedManuscriptWorld } from "./support/seed";
import { openToolbarOverflow } from "./support/toolbar-overflow";
import { expect, test } from "./support/world-fixture";

// T-709: the files of a part do not arrive, because the network is gone or the server has been
// updated. The page stays, and a further try brings the part with its styles.

const BOOK: Manuscript = {
  chapters: [{ id: "c1", title: "Die Ankunft", body: "Der Morgen lag still.", note: "" }],
};
const WORDS = " Dann kam der Wind.";
const text = (page: Page) => page.getByLabel("Kapiteltext");
const workspace = (page: Page, name: string) =>
  page.getByRole("navigation", { name: "Arbeitsbereich" }).getByRole("button", { name });
const again = (page: Page) => page.getByRole("button", { name: "Erneut versuchen" });

async function write(page: Page) {
  await text(page).click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.insertText(WORDS);
}

const savedText = async (page: Page, world: string) => {
  const answer = await page.request.get(`/api/manuscript?world=${world}`);
  return (await answer.json()).payload.chapters[0].body as string;
};

/** Holds files back, from before the page starts: it loads some parts ahead. */
async function holdBack(page: Page, files: RegExp, status?: number) {
  const held: string[] = [];
  await page.route(files, (route) => {
    held.push(route.request().url());
    return status ? route.fulfill({ status, body: "" }) : route.abort("connectionreset");
  });
  return { held, release: () => page.unroute(files) };
}

const openVersions = (page: Page) => page.keyboard.press("ControlOrMeta+Shift+s");
const openAssistant = (page: Page) =>
  page.getByRole("button", { name: "Lokalen Assistenten öffnen" }).click();

const PARTS = [
  {
    part: "a dialog",
    name: "Versionen & Sicherungen",
    files: /\/assets\/VersionsDialog-[^/]*\.js$/,
    open: openVersions,
  },
  {
    part: "a dialog, its styles",
    name: "Versionen & Sicherungen",
    files: /\/assets\/VersionsDialog-[^/]*\.css$/,
    open: openVersions,
  },
  {
    part: "the writing garden, a file it builds on",
    name: "Schreibgarten",
    files: /\/assets\/gardenText-[^/]*\.(js|css)$/,
    open: (page: Page) => openToolbarOverflow(page, "Manuskript", "Schreibgarten"),
  },
  {
    part: "a view",
    name: "Figuren",
    files: /\/assets\/FigureWorkspace-[^/]*\.js$/,
    status: 404,
    open: (page: Page) => workspace(page, "Figuren").click(),
  },
  {
    part: "a view, its styles",
    name: "Figuren",
    files: /\/assets\/FigureWorkspace-[^/]*\.css$/,
    open: (page: Page) => workspace(page, "Figuren").click(),
  },
  {
    part: "the assistant",
    name: "Assistent",
    files: /\/assets\/AssistantDrawer-[^/]*\.(js|css)$/,
    status: 404,
    open: openAssistant,
  },
];

for (const { part, name, files, status, open } of PARTS) {
  test(`${part} that cannot be loaded leaves the text in place and opens later`, async ({
    page,
  }) => {
    const { held, release } = await holdBack(page, files, status);
    const world = await seedManuscriptWorld(page, "Fehlender Teil", BOOK);
    await write(page);
    await open(page);

    const message = page.getByText(`„${name}“ lässt sich gerade nicht öffnen`);
    await expect(message).toBeVisible();
    await expect(page.getByRole("button", { name: "Seite neu laden" })).toBeVisible();
    await expect.poll(() => savedText(page, world.id)).toContain(WORDS);
    const view = name === "Figuren";
    if (!view) await expect(text(page)).toContainText(WORDS);

    const before = held.length;
    await again(page).click();
    await expect.poll(() => held.length).toBeGreaterThan(before);
    await expect(again(page)).toBeEnabled();
    await expect(again(page)).toBeFocused();
    await expect(message).toBeVisible();

    await release();
    const arrived = new Set<string>();
    page.on("response", (answer) => {
      if (answer.ok()) arrived.add(answer.url());
    });
    await again(page).click();
    await expect(message).toHaveCount(0);
    for (const url of new Set(held)) expect([...arrived]).toContain(url);
    // Every style file of the part is in force.
    const styles = [...new Set(held)].filter((url) => url.endsWith(".css"));
    const inForce = await page.evaluate(() =>
      [...document.styleSheets].filter((sheet) => sheet.cssRules.length).map((sheet) => sheet.href),
    );
    for (const url of styles) expect(inForce).toContain(url);

    if (view) {
      await expect(page.getByRole("toolbar", { name: "Figuren" })).toBeVisible();
      await workspace(page, "Text").click();
    } else if (name === "Assistent") {
      await expect(page.getByRole("complementary", { name: /Assistent/ })).toBeVisible();
    } else {
      await expect(page.getByRole("dialog", { name, exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
    }
    await expect(text(page)).toContainText(WORDS);
  });
}

test("Another view stays open to the author, and a closed message tries again when reopened", async ({
  page,
}) => {
  const { release } = await holdBack(page, /\/assets\/(FigureWorkspace|VersionsDialog)-/);
  await seedManuscriptWorld(page, "Fehlender Teil", BOOK);
  await write(page);
  await workspace(page, "Figuren").click();
  await expect(page.getByRole("alert")).toContainText("„Figuren“ lässt sich gerade nicht öffnen");
  await workspace(page, "Text").click();
  await expect(text(page)).toContainText(WORDS);

  await text(page).click();
  await openVersions(page);
  await expect(page.getByRole("dialog", { name: /nicht öffnen/ })).toBeVisible();
  await expect(again(page)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(text(page)).toBeFocused();
  await release();
  await openVersions(page);
  await expect(
    page.getByRole("dialog", { name: "Versionen & Sicherungen", exact: true }),
  ).toBeVisible();
});

test("Reloading from the message saves the last words first", async ({ page }) => {
  await holdBack(page, /\/assets\/FigureWorkspace-/);
  const world = await seedManuscriptWorld(page, "Fehlender Teil", BOOK);
  await workspace(page, "Figuren").click();
  const reload = page.getByRole("button", { name: "Seite neu laden" });
  await expect(reload).toBeVisible();
  await workspace(page, "Text").click();
  await write(page);
  await workspace(page, "Figuren").click();
  const reloaded = page.waitForEvent("load");
  await reload.click();
  await reloaded;
  expect(await savedText(page, world.id)).toContain(WORDS);
  await expect(text(page)).toContainText(WORDS);
});

import type { Page } from "@playwright/test";
import { putVersioned } from "./support/seed";
import { createTestWorld, expect, test } from "./support/world-fixture";

// T-432: a click on a source of the assistant opens the chapter at the cited paragraph.

const FILLER = Array.from({ length: 60 }, (_, number) => `Absatz ${number} erzählt vom Hafen.`);
const CITED = "Anna wartete am Kai auf das Schiff aus Lübeck.";

async function ask(page: Page, cited: string, compact = false) {
  const world = await createTestWorld(page, "Beleg");
  await putVersioned(page, `/api/manuscript?world=${world.id}`, (revision) => ({
    contract: "quiltor.manuscript",
    version: 1,
    revision,
    payload: {
      chapters: [
        { id: "c-first", title: "Anfang", body: "Kurz.", note: "" },
        {
          id: "c-harbour",
          title: "Am Kai",
          body: [...FILLER, CITED, ...FILLER].join("\n\n"),
          note: "",
        },
      ],
    },
  }));
  await page.route("**/api/assistant/status*", (route) =>
    route.fulfill({
      json: { ok: true, available: true, mode: "local", reason: "", chunks: 2 },
    }),
  );
  await page.route("**/api/assistant/jobs", (route) =>
    route.fulfill({
      json: {
        ok: true,
        created: true,
        job: {
          id: "job-evidence",
          status: "completed",
          error: "",
          errorType: "",
          cancelRequested: false,
          createdAt: "2026-12-27T12:00:00Z",
          result: {
            ok: true,
            message: "Anna wartet am Kai.",
            proposals: [],
            sources: [
              {
                id: "chapter:c-harbour:1",
                kind: "chapter",
                title: "Am Kai",
                text: cited,
                target: { workspace: "text", id: "c-harbour" },
                contextClass: "manuscript",
              },
            ],
          },
        },
      },
    }),
  );
  await page.goto(`/?world=${world.id}`);
  await page.getByRole("toolbar", { name: "Manuskript" }).waitFor();
  await page.getByRole("button", { name: "Lokalen Assistenten öffnen" }).click();
  const drawer = page.getByRole(compact ? "dialog" : "complementary", {
    name: "Lokaler Assistent",
  });
  await drawer.getByRole("textbox", { name: "Nachricht an den lokalen Assistenten" }).fill("Wer?");
  await drawer.getByRole("button", { name: "Nachricht senden" }).click();
  await drawer.getByText("Quellen · 1").click();
  await drawer.getByRole("button", { name: "Am Kai", exact: true }).click();
}

const caretLine = (page: Page) =>
  page.evaluate(() => {
    const anchor = document.getSelection()?.anchorNode;
    const element = anchor instanceof Element ? anchor : anchor?.parentElement;
    return element?.closest(".cm-line")?.textContent ?? "";
  });

test("a source opens its chapter at the cited paragraph", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "wide", "The drawer is a side panel only when wide.");

  await ask(page, CITED);

  await expect(page.locator(".cm-line", { hasText: CITED })).toBeInViewport();
  await expect.poll(() => caretLine(page)).toBe(CITED);
  await expect(page.getByText("Die belegte Stelle steht nicht mehr im Text.")).toBeHidden();
});

test("a passage that is gone opens the chapter and says so", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "wide", "The drawer is a side panel only when wide.");

  await ask(page, "Diesen Satz hat die Autorin gestrichen.");

  await expect(page.getByLabel("Kapiteltext")).toContainText("Absatz 0 erzählt vom Hafen.");
  await expect(page.getByText("Die belegte Stelle steht nicht mehr im Text.")).toBeVisible();
});

test("on a compact screen the sheet closes and the editor takes the focus", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "compact",
    "The assistant covers the text only when compact.",
  );

  await ask(page, CITED, true);

  await expect(page.getByRole("dialog", { name: "Lokaler Assistent" })).toBeHidden();
  await expect.poll(() => caretLine(page)).toBe(CITED);
  await expect(page.getByLabel("Kapiteltext")).toBeFocused();
});

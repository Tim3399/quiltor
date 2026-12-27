import type { Locator, Page } from "@playwright/test";

/** What `/api/assistant/status` says of a local model that is ready. */
export async function mockAssistantStatus(page: Page, status: Record<string, unknown> = {}) {
  await page.route("**/api/assistant/status*", (route) =>
    route.fulfill({
      json: { ok: true, available: true, mode: "local", reason: "", chunks: 0, ...status },
    }),
  );
}

/** Answers every question to the assistant with a job that is completed already. */
export async function mockCompletedJob(
  page: Page,
  { id, createdAt, result }: { id: string; createdAt: string; result: Record<string, unknown> },
) {
  await page.route("**/api/assistant/jobs", (route) =>
    route.fulfill({
      json: {
        ok: true,
        created: true,
        job: {
          id,
          status: "completed",
          error: "",
          errorType: "",
          cancelRequested: false,
          createdAt,
          result: { ok: true, ...result },
        },
      },
    }),
  );
}

/** Opens the assistant: a sheet on a phone, a side panel on anything wider. */
export async function openAssistantDrawer(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "Lokalen Assistenten öffnen" }).click();
  const compact = (page.viewportSize()?.width ?? 0) < 720;
  return page.getByRole(compact ? "dialog" : "complementary", { name: "Lokaler Assistent" });
}

export async function askAssistant(drawer: Locator, question: string) {
  await drawer
    .getByRole("textbox", { name: "Nachricht an den lokalen Assistenten" })
    .fill(question);
  await drawer.getByRole("button", { name: "Nachricht senden" }).click();
}

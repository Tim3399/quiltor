import type { Locator, Page } from "@playwright/test";
import { seedExampleWorld } from "./support/example-world";
import {
  DAY_RESET,
  type HostedUsage,
  NEARLY_SPENT,
  SPENT,
  startHostedUsage,
} from "./support/hosted-usage";
import { expect, test as base } from "./support/world-fixture";

/**
 * The server engine's usage limits as a hosted account meets them, against a real ledger
 * (T-584, F-584-4). Nothing of /api/assistant/usage or of the 429 is stubbed: a Quiltor of its
 * own reads a limits file with a price above zero and a ledger filled before it started. See
 * support/hosted-usage.ts.
 */
const test = base.extend<object, { hosted: HostedUsage }>({
  hosted: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the dependencies from the pattern.
    async ({}, use) => {
      const hosted = await startHostedUsage();
      try {
        await use(hosted);
      } finally {
        await hosted.stop();
      }
    },
    { scope: "worker", timeout: 120_000 },
  ],
  baseURL: async ({ hosted }, use) => use(hosted.quiltorUrl),
});

/** The reset of the meter's day, as the page writes it. */
async function dayReset(page: Page): Promise<string> {
  return page.evaluate(
    (iso) => new Date(iso).toLocaleString("de", { dateStyle: "medium", timeStyle: "short" }),
    DAY_RESET,
  );
}

async function signIn(page: Page, hosted: HostedUsage, sub: string): Promise<void> {
  await hosted.signInAs(sub);
  await page.goto("/login");
  await page.waitForURL((url) => url.pathname === "/");
}

async function openAssistant(page: Page): Promise<Locator> {
  await seedExampleWorld(page);
  await page.getByRole("button", { name: "Lokalen Assistenten öffnen" }).click();
  const drawer = page.getByRole("complementary", { name: "Lokaler Assistent" });
  // Headless, without WebGPU, the server engine is the only one and no switch is shown.
  await expect(drawer.getByText("Server-KI · nur Vorschläge")).toBeVisible();
  return drawer;
}

test("An account near its day limit sees its share and the notice", async ({ page, hosted }) => {
  await signIn(page, hosted, NEARLY_SPENT);
  const drawer = await openAssistant(page);

  // 850 000 of 1 000 000 micro-dollars today, of 10 000 000 this month.
  await expect(drawer.getByText("Heute 85 % · diesen Monat 8 % genutzt")).toBeVisible();
  await expect(
    drawer.getByText(
      `Du hast heute schon 85 % deines Kontingents für die Server-KI genutzt. Es beginnt am ${await dayReset(page)} neu.`,
    ),
  ).toBeVisible();
});

test("A spent account is refused with its reset time", async ({ page, hosted }) => {
  await signIn(page, hosted, SPENT);
  const drawer = await openAssistant(page);
  await expect(drawer.getByText("Heute 100 % · diesen Monat 10 % genutzt")).toBeVisible();

  const refused = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/assistant/jobs") && response.request().method() === "POST",
  );
  await drawer
    .getByRole("textbox", { name: "Nachricht an den lokalen Assistenten" })
    .fill("Wer ist Mara?");
  await drawer.getByRole("button", { name: "Nachricht senden" }).click();
  const answer = await refused;
  expect(answer.status()).toBe(429);
  expect((await answer.json()).error).toMatchObject({
    code: "assistant.quota_exceeded",
    retryable: false,
    params: { scope: "day" },
  });

  // No browser engine is on offer here, so the refusal does not speak of one (F-584-12): the
  // whole text, as a substring would match with that sentence behind it too (F-584-18).
  await expect(
    drawer.getByText(
      `Dein Kontingent für die Server-KI ist aufgebraucht. Am ${await dayReset(page)} steht sie dir wieder zur Verfügung.`,
      { exact: true },
    ),
  ).toBeVisible();
});

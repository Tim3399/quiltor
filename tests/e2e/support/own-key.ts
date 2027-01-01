import type { Page } from "@playwright/test";

/** Made up for the suite: no provider ever gave it out, and page.route answers for them all. */
const TEST_KEY = "sk-proj-only-made-up-for-the-suite-7Q2x";

/** Where the browser sends an own key's calls by default (platform/http/providerCall.ts). */
export const OPENAI_CHAT = "https://api.openai.com/v1/chat/completions";

/** Opens every page of this tab from now on with a key for OpenAI, as if entered before (T-264).
 * The server has one user, "local". The engine is not chosen by that (T-264-F1). */
export async function keepOwnKey(page: Page): Promise<void> {
  await page.addInitScript((key) => {
    sessionStorage.setItem("quiltor-secret:local:assistant-key-openai", key);
  }, TEST_KEY);
}

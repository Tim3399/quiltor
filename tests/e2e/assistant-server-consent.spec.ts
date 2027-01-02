import type { Locator, Page } from "@playwright/test";
import { askAssistant, openAssistantDrawer } from "./support/assistant";
import { seedExampleWorld } from "./support/example-world";
import { type HostedConsent, startHostedConsent } from "./support/hosted-consent";
import { expect, test as base } from "./support/world-fixture";

/**
 * A hosted account and an outside provider (T-713): the notice before the first use, the
 * agreement, one answer and the withdrawal, against a Quiltor of its own. See
 * support/hosted-consent.ts.
 */
const test = base.extend<object, { hosted: HostedConsent }>({
  hosted: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the dependencies from the pattern.
    async ({}, use) => {
      const hosted = await startHostedConsent();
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

// A server of its own, a sign-in and a seeded world before the first step.
test.describe.configure({ timeout: 120_000 });

async function open(page: Page, hosted: HostedConsent, sub: string): Promise<Locator> {
  await hosted.signInAs(sub);
  await page.goto("/login");
  await page.waitForURL((url) => url.pathname === "/");
  await seedExampleWorld(page);
  return openAssistantDrawer(page);
}

const notice = (drawer: Locator) =>
  drawer.getByRole("region", { name: "Zustimmung zur Server-KI" });
const message = (drawer: Locator) =>
  drawer.getByRole("textbox", { name: "Nachricht an den lokalen Assistenten" });

/** Tabs until `target` has the focus, and fails where the keyboard does not reach it. */
async function tabTo(page: Page, target: Locator): Promise<void> {
  for (let step = 0; step < 60; step += 1) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  await expect(target).toBeFocused();
}

/** A question that makes the conversation longer than the window. */
const LONG_QUESTION = `Wer ist Mara? ${"Erzähle mir alles über sie. ".repeat(130)}`;

const height = async (drawer: Locator) =>
  (await drawer.locator(".assistant-messages").boundingBox())?.height ?? 0;

const overflow = (page: Page) =>
  page
    .locator(".assistant-drawer")
    .evaluate((element) => element.scrollHeight - element.clientHeight);

/** The notice is whole in front of her, without focus or scrolling. */
async function expectWholeNotice(drawer: Locator): Promise<void> {
  const asked = notice(drawer);
  await expect(asked.getByText("außerhalb der Europäischen Union")).toBeInViewport({ ratio: 1 });
  await expect(asked.getByRole("button", { name: "Zustimmen", exact: true })).toBeInViewport({
    ratio: 1,
  });
}

/** Notice, agree, one answer, withdraw -- every step with the keyboard. */
async function agreeAskWithdraw(page: Page, drawer: Locator): Promise<void> {
  const asked = notice(drawer);
  await expect(asked).toContainText("Anthropic");
  await expect(asked).toContainText("außerhalb der Europäischen Union");
  await expect(asked).toContainText("Du musst nicht zustimmen");
  await expect(message(drawer)).toBeDisabled();

  const agree = asked.getByRole("button", { name: "Zustimmen", exact: true });
  await tabTo(page, agree);
  await expect(agree).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Enter");
  await expect(asked).toContainText("Die Server-KI sendet Texte an Anthropic.");
  await expect(asked).toBeFocused();

  await askAssistant(drawer, LONG_QUESTION);
  // The first job of a fresh server reads the whole world, which is slow on a busy machine.
  await expect(drawer.getByText("Mara lebt am Hafen.")).toBeVisible({ timeout: 45_000 });

  const conversation = drawer.locator(".assistant-messages");
  expect(
    await conversation.evaluate((element) => element.scrollHeight - element.clientHeight),
  ).toBeGreaterThan(0);
  console.log(
    `conversation, agreed, ${page.viewportSize()?.width} px wide: ${await height(drawer)}`,
  );
  // The drawer itself does not scroll: only its conversation does.
  if ((page.viewportSize()?.width ?? 0) >= 720) {
    await expect.poll(() => overflow(page)).toBe(0);
  }
  await page.screenshot({ path: test.info().outputPath("consent-agreed.png") });

  const withdraw = asked.getByRole("button", { name: "Zustimmung widerrufen" });
  await withdraw.focus();
  await page.keyboard.press("Enter");
  await expect(asked).toContainText("Bevor die Server-KI deine Texte bekommt");
  await expect(message(drawer)).toBeDisabled();
  await page.screenshot({ path: test.info().outputPath("consent-asking.png") });
}

test("A hosted account agrees, gets an answer and withdraws", async ({ page, hosted }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const drawer = await open(page, hosted, "e2e-consent-wide");
  await agreeAskWithdraw(page, drawer);
  await expectWholeNotice(drawer);

  // The same where she comes back to a stored conversation.
  await page.reload();
  const again = await openAssistantDrawer(page);
  await expect(again.getByText("Mara lebt am Hafen.")).toBeAttached();
  await expect.poll(() => overflow(page)).toBe(0);
  await expectWholeNotice(again);
});

test("The same at 320 px in the dark", async ({ page, hosted }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 320, height: 568 });
  // A browser with WebGPU, so that the notice offers both ways.
  await page.addInitScript(() => {
    const adapter = { info: { vendor: "nvidia", architecture: "ada", description: "" } };
    Object.defineProperty(Navigator.prototype, "gpu", {
      get: () => ({ requestAdapter: async () => adapter }),
    });
  });
  const drawer = await open(page, hosted, "e2e-consent-narrow");
  await expect(notice(drawer)).toBeVisible();
  const overflow = await notice(drawer).evaluate(
    (element) => element.scrollWidth - element.clientWidth,
  );
  expect(overflow).toBe(0);
  await agreeAskWithdraw(page, drawer);

  const asked = notice(drawer);
  const both = [
    asked.getByRole("button", { name: "Zustimmen", exact: true }),
    asked.getByRole("button", { name: "KI im Browser verwenden" }),
  ];
  const panel = drawer.locator(".assistant-status");
  expect(await panel.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
  // By scrolling...
  await panel.evaluate((element) => element.scrollTo(0, 0));
  await panel.hover();
  for (const button of both) {
    await expect(async () => {
      await page.mouse.wheel(0, 80);
      await expect(button).toBeInViewport({ ratio: 1, timeout: 200 });
    }).toPass();
  }
  // ... and by keyboard.
  for (const button of both) {
    await tabTo(page, button);
    await expect(button).toBeInViewport({ ratio: 1 });
  }
});

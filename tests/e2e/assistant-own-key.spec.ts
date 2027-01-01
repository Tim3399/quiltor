import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page, Request } from "@playwright/test";
import { seedManuscriptWorld } from "./support/seed";
import { startTestHooksServer, type TestHooksServer } from "./support/test-hooks-server";
import { test as base, createTestWorld, expect } from "./support/world-fixture";

// An author's own key, from the field to the answer (T-264), against dist/ and the policy that
// ships. No provider is called: page.route answers in the shapes their documentation shows
// (engines/cloud/recordedShapes.json). The relay between browser and server is real.
const test = base.extend<object, { hooksServer: TestHooksServer }>({
  hooksServer: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the dependencies from the pattern.
    async ({}, use) => {
      const server = await startTestHooksServer();
      try {
        await use(server);
      } finally {
        await server.stop();
      }
    },
    { scope: "worker", timeout: 120_000 },
  ],
  baseURL: async ({ hooksServer }, use) => use(hooksServer.url),
});

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "*, Authorization",
  "Access-Control-Allow-Methods": "POST",
};

const chat = (text: string) => ({
  choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
});

// The keys are made up: no provider ever gave them out.
const PROVIDERS = [
  {
    id: "openai",
    name: "OpenAI",
    url: "https://api.openai.com/v1/chat/completions",
    key: "sk-proj-only-made-up-for-the-suite-7Q2x",
    header: "authorization",
    model: "gpt-6-luna",
    answer: chat,
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    url: "https://openrouter.ai/api/v1/chat/completions",
    key: "sk-or-v1-only-made-up-for-the-suite-4M8k",
    header: "authorization",
    model: "openai/gpt-6-luna",
    answer: chat,
  },
  {
    id: "anthropic",
    name: "Anthropic",
    url: "https://api.anthropic.com/v1/messages",
    key: "sk-ant-api03-only-made-up-for-the-suite-9Z4w",
    header: "x-api-key",
    model: "claude-haiku-5-5",
    answer: (text: string) => ({
      type: "message",
      role: "assistant",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 5 },
    }),
  },
] as const;

/** Shows this local server to the page as a hosted one without the premium role (D-205). */
async function presentPageAsHosted(page: Page) {
  await page.route("**/api/capabilities", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({
      response,
      json: {
        ...body,
        instance: { ...body.instance, assistantInstall: false },
        user: { ...body.user, serverAi: false },
      },
    });
  });
}

async function openDrawer(page: Page, worldId: string): Promise<Locator> {
  await page.goto(`/?world=${worldId}`);
  await expect(page.getByRole("toolbar", { name: "Manuskript" })).toBeVisible();
  await page.getByRole("button", { name: "Lokalen Assistenten öffnen" }).click();
  const drawer =
    (page.viewportSize()?.width || 0) < 720
      ? page.getByRole("dialog", { name: "Lokaler Assistent" })
      : page.getByRole("complementary", { name: "Lokaler Assistent" });
  await expect(drawer.getByRole("radio", { name: "Eigener Schlüssel" })).toBeChecked();
  return drawer;
}

/** Everything a request carries, for a search. */
async function carried(request: Request): Promise<string> {
  return [
    request.url(),
    JSON.stringify(await request.allHeaders().catch(() => request.headers())),
    request.postData() ?? "",
  ].join("\n");
}

for (const provider of PROVIDERS) {
  test(`With a key for ${provider.name} the chat answers and the world update proposes`, async ({
    page,
    browser,
    baseURL,
  }) => {
    const chapter = { id: "c1", title: "Am Hafen", body: "Ada Brandt wartet am Hafen.", note: "" };
    const world = await seedManuscriptWorld(
      page,
      `Eigener Schlüssel ${provider.name}`,
      { chapters: [chapter], folders: [], activeChapterId: "c1" } as never,
      { open: false },
    );
    await presentPageAsHosted(page);

    const toQuiltor: Promise<string>[] = [];
    const logged: string[] = [];
    page.on("request", (request) => {
      if (request.url().startsWith(String(baseURL))) toQuiltor.push(carried(request));
    });
    page.on("console", (message) => logged.push(message.text()));

    const calls: Request[] = [];
    let reply: object = {
      step: {
        action: "final",
        final: { message: "Ada wohnt am Hafen.", citations: [], proposals: [] },
      },
    };
    await page.route(provider.url, (route) => {
      if (route.request().method() === "OPTIONS") {
        return route.fulfill({ status: 204, headers: CORS });
      }
      calls.push(route.request());
      return route.fulfill({
        status: 200,
        headers: CORS,
        json: provider.answer(JSON.stringify(reply)),
      });
    });

    const drawer = await openDrawer(page, world.id);
    await drawer.getByRole("combobox", { name: "KI-Anbieter" }).selectOption(provider.id);
    // Said before the field: who gets the texts, where, who pays, and that Quiltor gets no key.
    const notice = drawer.getByText(`Der Assistent antwortet dann über ${provider.name} in den`);
    await expect(notice).toContainText(`${provider.name} rechnet jede Anfrage mit dir ab`);
    const field = drawer.getByLabel("API-Schlüssel");
    const [noticeBox, fieldBox] = [await notice.boundingBox(), await field.boundingBox()];
    expect((noticeBox?.y ?? 0) + (noticeBox?.height ?? 0)).toBeLessThan(fieldBox?.y ?? 0);
    // The whole way with the keyboard alone.
    await field.focus();
    await page.keyboard.insertText(provider.key);
    await page.keyboard.press("Enter");
    const stored = drawer.getByText(
      `${provider.name} · Schlüssel endet auf ${provider.key.slice(-4)}`,
    );
    await expect(stored).toBeVisible();
    await expect(drawer.getByRole("textbox", { name: "Modell" })).toBeHidden();

    await drawer
      .getByRole("textbox", { name: "Nachricht an den lokalen Assistenten" })
      .fill("Wo wohnt Ada?");
    await drawer.getByRole("button", { name: "Nachricht senden" }).click();
    await expect(drawer.getByText("Ada wohnt am Hafen.")).toBeVisible();
    expect(calls[0].postDataJSON().model).toBe(provider.model);
    expect((await calls[0].allHeaders())[provider.header]).toContain(provider.key);

    // A model of her own, and a job with proposals.
    await stored.click();
    await drawer.getByRole("textbox", { name: "Modell" }).fill("a-model/of-her-own");
    await drawer.getByRole("textbox", { name: "Modell" }).press("Enter");
    await stored.click();
    reply = {
      proposals: [
        {
          kind: "create_element",
          tempId: "new:p1",
          element: { type: "person", name: "Ada Brandt" },
        },
      ],
      citations: [],
      message: "Eine neue Figur.",
    };
    const before = calls.length;
    await drawer.getByRole("button", { name: "Welt aktualisieren" }).click();
    // This waits for the end of the job, not for a reaction of the page.
    await expect(drawer.getByText("Ada Brandt").first()).toBeVisible({ timeout: 20_000 });
    await expect(drawer.getByText("1 Vorschlag").first()).toBeVisible();
    expect(calls[before].postDataJSON().model).toBe("a-model/of-her-own");

    // The key went to the provider and nowhere else.
    expect(toQuiltor.length).toBeGreaterThan(3);
    expect((await Promise.all(toQuiltor)).filter((sent) => sent.includes(provider.key))).toEqual(
      [],
    );
    expect(logged.filter((line) => line.includes(provider.key))).toEqual([]);
    for (const kind of ["manuscript", "state", "storyboards"]) {
      const answer = await page.request.get(`/api/${kind}?world=${world.id}`);
      expect(answer.ok(), kind).toBeTruthy();
      expect(await answer.text()).not.toContain(provider.key);
    }

    // A new session of the browser has no key: the box was not ticked.
    const fresh = await browser.newContext({
      baseURL,
      storageState: await page.context().storageState(),
    });
    try {
      const next = await fresh.newPage();
      await presentPageAsHosted(next);
      const empty = await openDrawer(next, world.id);
      await expect(empty.getByLabel("API-Schlüssel")).toBeVisible();
    } finally {
      await fresh.close();
    }
  });
}

test("A remembered key outlives the session until it is forgotten", async ({
  page,
  browser,
  baseURL,
}) => {
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, "Gemerkter Schlüssel");
  await presentPageAsHosted(page);
  const drawer = await openDrawer(page, world.id);
  await drawer.getByLabel("API-Schlüssel").fill(PROVIDERS[0].key);
  await drawer.getByLabel("Auf diesem Gerät merken").check();
  await drawer.getByRole("button", { name: "Schlüssel verwenden" }).click();
  await expect(drawer.getByText("OpenAI · Schlüssel endet auf 7Q2x")).toBeVisible();

  const later = await browser.newContext({
    baseURL,
    storageState: await page.context().storageState(),
  });
  try {
    const next = await later.newPage();
    await presentPageAsHosted(next);
    const again = await openDrawer(next, world.id);
    await again.getByText("OpenAI · Schlüssel endet auf 7Q2x").click();
    await again.getByRole("button", { name: "Schlüssel vergessen" }).click();
    await expect(again.getByLabel("API-Schlüssel")).toBeFocused();
    await next.reload();
    const empty = await openDrawer(next, world.id);
    await expect(empty.getByLabel("API-Schlüssel")).toBeVisible();
    const kept = await next.evaluate(() =>
      JSON.stringify([{ ...localStorage }, { ...sessionStorage }]),
    );
    expect(kept).not.toContain(PROVIDERS[0].key);
  } finally {
    await later.close();
  }
});

for (const { colorScheme, width } of [
  { colorScheme: "light", width: 320 },
  { colorScheme: "dark", width: 320 },
  { colorScheme: "light", width: 1280 },
] as const) {
  test(`The panel fits ${width} px and is accessible, ${colorScheme}`, async ({
    page,
  }, testInfo) => {
    await page.emulateMedia({ colorScheme });
    await page.setViewportSize({ width, height: 720 });
    // world: reads no world content, an empty world is enough.
    const world = await createTestWorld(page, "Schlüssel auf schmalem Schirm");
    await presentPageAsHosted(page);
    const drawer = await openDrawer(page, world.id);
    await drawer.getByRole("combobox", { name: "KI-Anbieter" }).selectOption("openrouter");
    await drawer.getByLabel("API-Schlüssel").fill("sk-ant-oat01-only-made-up-for-the-suite");
    await drawer.getByRole("button", { name: "Schlüssel verwenden" }).click();
    await expect(drawer.getByText(/Das ist die Anmeldung eines Abos/)).toBeVisible();
    const panel = page.locator(".cloud-panel");
    const wide = await panel.evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(wide).toBeLessThanOrEqual(0);
    const box = await panel.boundingBox();
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(width);
    // The open panel scrolls in itself: what is above and below it stays in the window.
    await expect(drawer.getByRole("button", { name: "Assistent schließen" })).toBeInViewport({
      ratio: 1,
    });
    await expect(drawer.getByRole("button", { name: "Nachricht senden" })).toBeInViewport({
      ratio: 1,
    });
    const accessibility = await new AxeBuilder({ page }).include(".cloud-panel").analyze();
    expect(accessibility.violations).toEqual([]);
    await testInfo.attach(`own-key-${width}-${colorScheme}`, {
      body: await panel.screenshot(),
      contentType: "image/png",
    });
  });
}

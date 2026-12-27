import { readFileSync } from "node:fs";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page, Request, Route } from "@playwright/test";
import { ROOT } from "./support/python-process";
import { seedManuscriptWorld } from "./support/seed";
import { startTestHooksServer, type TestHooksServer } from "./support/test-hooks-server";
import { test as base, createTestWorld, expect } from "./support/world-fixture";

// A job on a browser engine, end to end against dist/ with the cspGuard (T-61 part 6, 8a).
//
// The engine is the cloud executor's test profile from T-61 part 8a: offered only when the
// server reports instance.testHooks, so the spec runs against a Quiltor of its own with
// QUILTOR_TEST_HOOKS=1 and QUILTOR_CSP=enforce (support/test-hooks-server.ts). The server on
// :8010 keeps running without them. Playwright answers the provider call through page.route;
// the relay between browser and server is real.
//
// baseURL comes from a worker fixture, not from beforeAll: createTestWorld and every other
// page.request must reach this server, not :8010.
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

/** The world the last drawer opened on, so a failure report can ask for its status. */
let lastWorld = "";

// On a failure the report says what this server told the browser: CI runners differ.
test.afterEach(async ({ hooksServer, request }, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus) return;
  const read = async (path: string) => {
    try {
      const response = await request.get(path);
      return `${response.status()} ${await response.text()}`;
    } catch (error) {
      return String(error);
    }
  };
  const report = [
    `server: ${hooksServer.url}`,
    `capabilities: ${await read("/api/capabilities")}`,
    `local assistant status: ${await read(`/api/assistant/status?world=${lastWorld}`)}`,
    `server output:\n${hooksServer.output()}`,
  ].join("\n");
  console.log(`[assistant-client-relay] ${testInfo.title}\n${report}`);
  await testInfo.attach("test-hooks-server", { body: report, contentType: "text/plain" });
});

const POLICY = JSON.parse(
  readFileSync(join(ROOT, "src/quiltor/bootstrap/csp-policy.json"), "utf8"),
) as { testHooksOrigin: string };
const PROVIDER = `${POLICY.testHooksOrigin}/v1/chat/completions`;
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "POST",
};
const RUNNING_ELSEWHERE =
  "Es läuft schon ein Auftrag mit deiner eigenen KI, vielleicht in einem anderen Tab oder Browser. Ist der geschlossen, endet der Auftrag nach einigen Minuten von selbst.";

function isJobsPost(request: Request): boolean {
  return new URL(request.url()).pathname === "/api/assistant/jobs" && request.method() === "POST";
}

function completion(message: string) {
  return {
    status: 200,
    headers: CORS,
    json: {
      choices: [
        {
          message: {
            role: "assistant",
            // The tool-step schema wraps each step in `step` (T-179 part 3, lac-schema-v1).
            content: JSON.stringify({
              step: { action: "final", final: { message, citations: [], proposals: [] } },
            }),
          },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    },
  };
}

/** Answers every provider call with `message`. */
async function provider(page: Page, message: string) {
  await page.unroute(PROVIDER);
  await page.route(PROVIDER, (route) =>
    route.request().method() === "OPTIONS"
      ? route.fulfill({ status: 204, headers: CORS })
      : route.fulfill(completion(message)),
  );
}

/** Holds every provider call open; the returned list fills as calls arrive. */
async function silentProvider(page: Page): Promise<Route[]> {
  const held: Route[] = [];
  await page.unroute(PROVIDER);
  await page.route(PROVIDER, (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers: CORS });
    held.push(route);
  });
  return held;
}

/** Shows this local server to the page as a hosted one without the premium role. */
async function presentPageAsHosted(page: Page) {
  // Browser engines are offered only on a hosted server (D-205, T-275 Nachtrag 3); this
  // local server is shown as one, with an account that lacks the premium role, so the test
  // profile is the engine that is chosen.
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

async function openAssistant(page: Page, worldId: string): Promise<Locator> {
  lastWorld = worldId;
  await presentPageAsHosted(page);
  await page.goto(`/?world=${worldId}`);
  return showAssistant(page);
}

async function showAssistant(page: Page): Promise<Locator> {
  await expect(page.getByRole("toolbar", { name: "Manuskript" })).toBeVisible();
  await page.getByRole("button", { name: "Lokalen Assistenten öffnen" }).click();
  const drawer =
    (page.viewportSize()?.width || 0) < 720
      ? page.getByRole("dialog", { name: "Lokaler Assistent" })
      : page.getByRole("complementary", { name: "Lokaler Assistent" });
  await expect(drawer.getByRole("radio", { name: "Server-KI" })).toBeDisabled();
  await expect(drawer.getByRole("radio", { name: "Eigener Schlüssel" })).toBeChecked();
  await expect(drawer.getByText("Eigener Schlüssel · nur Vorschläge")).toBeVisible();
  return drawer;
}

async function send(drawer: Locator, text: string) {
  await drawer.getByRole("textbox", { name: "Nachricht an den lokalen Assistenten" }).fill(text);
  await drawer.getByRole("button", { name: "Nachricht senden" }).click();
}

test("The answer of a browser engine appears in the conversation", async ({ page }) => {
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, "Eigene Engine antwortet");
  await provider(page, "Ada wohnt am Hafen.");
  const drawer = await openAssistant(page, world.id);
  const call = page.waitForRequest(
    (request) => request.url() === PROVIDER && request.method() === "POST",
  );
  const created = page.waitForRequest((request) => isJobsPost(request));
  await send(drawer, "Wo wohnt Ada?");
  // The executor names "openai", the provider the server accepts for the test profile.
  expect((await created).postDataJSON().engine).toEqual({ kind: "cloud", provider: "openai" });
  expect((await call).headers().authorization).toMatch(/^Bearer /);
  await expect(drawer.getByText("Ada wohnt am Hafen.")).toBeVisible();
});

test("A second tab with a running client job gets the 429 notice", async ({ page, context }) => {
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, "Eigene Engine in zwei Tabs");
  const held = await silentProvider(page);
  const first = await openAssistant(page, world.id);
  await send(first, "Wo wohnt Ada?");
  await expect.poll(() => held.length).toBe(1);

  const other = await context.newPage();
  try {
    // Another world, so the drawer does not pick up the first tab's job: the limit is per user.
    // world: reads no world content, an empty world is enough.
    const elsewhere = await createTestWorld(page, "Eigene Engine im zweiten Tab");
    const second = await openAssistant(other, elsewhere.id);
    await send(second, "Und Bela?");
    await expect(second.getByText(RUNNING_ELSEWHERE)).toBeVisible();
  } finally {
    await other.close();
  }
  await first.getByRole("button", { name: "Anfrage abbrechen" }).click();
});

test("After a cancel a new job can start at once", async ({ page }) => {
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, "Eigene Engine abbrechen");
  const held = await silentProvider(page);
  const drawer = await openAssistant(page, world.id);
  await send(drawer, "Wo wohnt Ada?");
  await expect.poll(() => held.length).toBe(1);
  const cancelled = page.waitForResponse(
    (response) => response.url().includes("/api/assistant/job/cancel") && response.ok(),
  );
  await drawer.getByRole("button", { name: "Anfrage abbrechen" }).click();
  await cancelled;

  await provider(page, "Bela wohnt im Turm.");
  const created = page.waitForResponse((response) => isJobsPost(response.request()));
  await send(drawer, "Wo wohnt Bela?");
  expect((await created).status()).toBe(202);
  await expect(drawer.getByText("Bela wohnt im Turm.")).toBeVisible();
  await expect(drawer.getByText(RUNNING_ELSEWHERE)).toHaveCount(0);
});

test("Closing the tab lets the client job fail", async ({ page, request }) => {
  // The job waits for the browser to pick up its call: 60 seconds (DELIVER_SECONDS).
  test.setTimeout(180_000);
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, "Eigene Engine geschlossen");
  await provider(page, "Kommt nie an.");
  // The tab's relay polls never reach the server, so its call stays undelivered when it closes.
  // Aborted rather than held: a held request may still go out when the page closes.
  let polled = false;
  await page.route("**/api/assistant/relay/next*", (route) => {
    polled = true;
    return route.abort();
  });
  const drawer = await openAssistant(page, world.id);
  const created = page.waitForResponse((response) => isJobsPost(response.request()));
  await send(drawer, "Wo wohnt Ada?");
  const response = await created;
  expect(response.status()).toBe(202);
  const body = response.request().postDataJSON() as Record<string, unknown>;
  const jobId = ((await response.json()) as { job: { id: string } }).job.id;
  await expect.poll(() => polled).toBe(true);
  await page.close();

  await expect
    .poll(
      async () => {
        const job = await request.get(`/api/assistant/job?id=${jobId}&world=${world.id}`);
        return ((await job.json()) as { job: { status: string } }).job.status;
      },
      { timeout: 100_000, intervals: [1_000] },
    )
    .toBe("failed");

  // Nothing of the closed tab holds the slot: the next client job is taken at once, not 429.
  const next = await request.post("/api/assistant/jobs", {
    data: body,
    headers: { "Idempotency-Key": crypto.randomUUID() },
  });
  expect(next.status(), await next.text()).toBe(202);
  const nextId = ((await next.json()) as { job: { id: string } }).job.id;
  const cancel = await request.post("/api/assistant/job/cancel", {
    data: { id: nextId, worldId: world.id },
  });
  expect(cancel.ok(), await cancel.text()).toBeTruthy();
});

// T-421: a page that comes back works its open job on.

/** A step that reads first: the job needs a second model call after it. */
const READ_STEP = {
  action: "tool_calls",
  toolCalls: [{ name: "search_world", arguments: { query: "Ada" } }],
};

/** Every relay request of a page from now on, as "resume", "next" or "answer". */
function relayRequests(page: Page): string[] {
  const seen: string[] = [];
  page.on("request", (request) => {
    const match = /\/api\/assistant\/relay\/(\w+)/.exec(request.url());
    if (match) seen.push(match[1]);
  });
  return seen;
}

/**
 * The model calls of a two-part job: the first reads, the second is held by the page that makes
 * it. From `answerFromNowOn` every call is answered, so the part is computed again and finishes.
 */
async function twoParts(page: Page, message: string) {
  const calls: Route[] = [];
  let answering = false;
  await page.unroute(PROVIDER);
  await page.route(PROVIDER, (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers: CORS });
    calls.push(route);
    if (answering) return route.fulfill(completion(message));
    if (calls.length > 1) return;
    const read = completion("");
    read.json.choices[0].message.content = JSON.stringify({ step: READ_STEP });
    return route.fulfill(read);
  });
  return {
    calls,
    answerFromNowOn() {
      answering = true;
    },
  };
}

async function sendAndReachPartTwo(page: Page, title: string) {
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, title);
  const parts = await twoParts(page, "Ada wohnt am Hafen.");
  const drawer = await openAssistant(page, world.id);
  await send(drawer, "Wo wohnt Ada?");
  await expect.poll(() => parts.calls.length).toBe(2);
  parts.answerFromNowOn();
  return { world, parts };
}

test("A reload through the world list, in part two, finishes the job", async ({ page }) => {
  const { world, parts } = await sendAndReachPartTwo(page, "Neuladen über die Weltliste");
  const relay = relayRequests(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Welt öffnen" })).toBeVisible();
  expect(relay).toEqual([]);
  await page.getByRole("button", { name: `${world.title} – Welt öffnen` }).click();
  // Taken up with the assistant closed, the first part not computed again.
  await expect.poll(() => relay.includes("answer")).toBe(true);
  expect(parts.calls.length).toBe(3);
  await expect(page.getByText("Ada wohnt am Hafen.")).toHaveCount(0);
  const drawer = await showAssistant(page);
  await expect(drawer.getByText("Ada wohnt am Hafen.")).toBeVisible();
  expect(relay.filter((kind) => kind === "resume")).toHaveLength(1);
});

test("A reload at the world's address with late capabilities finishes the job", async ({
  page,
}) => {
  const { world, parts } = await sendAndReachPartTwo(page, "Neuladen mit Adresse");
  const relay = relayRequests(page);
  let letThrough: () => void = () => {};
  const late = new Promise<void>((resolve) => {
    letThrough = resolve;
  });
  await page.route("**/api/capabilities", async (route) => {
    await late;
    await route.fallback();
  });
  await page.goto(`/?world=${world.id}`);
  await expect(page.getByRole("toolbar", { name: "Manuskript" })).toBeVisible();
  await page.waitForTimeout(1_500);
  expect(relay).toEqual([]);
  letThrough();
  await expect.poll(() => relay.includes("answer")).toBe(true);
  expect(parts.calls.length).toBe(3);
  const drawer = await showAssistant(page);
  await expect(drawer.getByText("Ada wohnt am Hafen.")).toBeVisible();
});

test("Leaving the world and coming back finishes the job", async ({ page }) => {
  const { world } = await sendAndReachPartTwo(page, "Weltwechsel und zurück");
  const relay = relayRequests(page);
  await page.getByRole("button", { name: "Mehr", exact: true }).click();
  await page.getByRole("menuitem", { name: "Zur Weltauswahl" }).click();
  await expect(page.getByRole("heading", { name: "Welt öffnen" })).toBeVisible();
  await page.getByRole("button", { name: `${world.title} – Welt öffnen` }).click();
  await expect.poll(() => relay.includes("answer")).toBe(true);
  expect(relay.filter((kind) => kind === "resume")).toHaveLength(1);
  // The drawer may still be open from before; its answer is in it either way.
  if ((await page.getByText("Ada wohnt am Hafen.").count()) === 0) await showAssistant(page);
  await expect(page.getByText("Ada wohnt am Hafen.")).toBeVisible();
});

test("A second tab leaves a computing tab alone for longer than a minute", async ({
  page,
  context,
}) => {
  // Longer than the minute a ticket waits to be picked up, below the two a cloud call may take.
  test.setTimeout(180_000);
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, "Zwei Tabs, einer rechnet");
  const held = await silentProvider(page);
  const first = await openAssistant(page, world.id);
  await send(first, "Wo wohnt Ada?");
  await expect.poll(() => held.length).toBe(1);

  const other = await context.newPage();
  try {
    const relay = relayRequests(other);
    let computed = 0;
    await other.route(PROVIDER, (route) => {
      computed += 1;
      return route.abort();
    });
    await presentPageAsHosted(other);
    await other.goto(`/?world=${world.id}`);
    await expect(other.getByRole("toolbar", { name: "Manuskript" })).toBeVisible();
    await other.waitForTimeout(65_000);
    expect(relay).toEqual([]);
    await held[0].fulfill(completion("Ada wohnt am Hafen."));
    await expect(first.getByText("Ada wohnt am Hafen.")).toBeVisible();
    expect(held.length).toBe(1);
    expect(computed).toBe(0);
    // The waiting tab reads the same answer.
    const second = await showAssistant(other);
    await expect(second.getByText("Ada wohnt am Hafen.")).toBeVisible();
    expect(relay.includes("next")).toBe(false);
  } finally {
    await other.close();
  }
});

test("The second tab takes the job over when the first is gone", async ({ page, context }) => {
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, "Erster Tab zu");
  const held = await silentProvider(page);
  const first = await context.newPage();
  const firstHeld = await silentProvider(first);
  const drawer = await openAssistant(first, world.id);
  await send(drawer, "Wo wohnt Ada?");
  await expect.poll(() => firstHeld.length).toBe(1);

  const relay = relayRequests(page);
  await provider(page, "Ada wohnt am Hafen.");
  const second = await openAssistant(page, world.id);
  await page.waitForTimeout(1_500);
  expect(relay).toEqual([]);
  await first.close();
  await expect(second.getByText("Ada wohnt am Hafen.")).toBeVisible();
  expect(relay.filter((kind) => kind === "resume")).toHaveLength(1);
  expect(held).toEqual([]);
});

test("A job of another session says so and can be cancelled", async ({ page }) => {
  const { world } = await sendAndReachPartTwo(page, "Andere Sitzung");
  // This local server has one session only; this is what a server answers another one.
  await page.route("**/api/assistant/relay/resume*", (route) =>
    route.fulfill({ status: 404, json: { ok: false, error: { code: "relay.ticket_not_found" } } }),
  );
  await page.goto(`/?world=${world.id}`);
  const drawer = await showAssistant(page);
  const notice = drawer.getByText(
    "Dieser Auftrag wurde in einer anderen Sitzung gestartet und kann hier nicht weiterlaufen. Brich ihn ab und starte ihn neu.",
  );
  await expect(notice).toBeVisible();
  const cancelled = page.waitForResponse(
    (response) => response.url().includes("/api/assistant/job/cancel") && response.ok(),
  );
  await drawer.getByRole("button", { name: "Anfrage abbrechen" }).click();
  await cancelled;
  await expect(notice).toHaveCount(0);
});

// T-416: a part that fails costs its own stretch, not the whole job.
test("A failed part leaves the rest and a note on what is missing", async ({ page }) => {
  // Each chapter fills more than half of a group's budget, so each is a group, and a call, of
  // its own. The second chapter's call and its one retry get a 400.
  const body = "Der Morgen lag still über dem Hafen. ".repeat(160);
  const chapters = ["Ankunft", "Der Nebel", "Abfahrt"].map((title, index) => ({
    id: `c${index + 1}`,
    title,
    body,
    note: "",
  }));
  const world = await seedManuscriptWorld(
    page,
    "Teilergebnis",
    { chapters, folders: [], activeChapterId: "c1" } as never,
    { open: false },
  );
  let calls = 0;
  await page.route(PROVIDER, (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers: CORS });
    calls += 1;
    if (calls === 2 || calls === 3)
      return route.fulfill({ status: 400, headers: CORS, json: { error: { code: "refused" } } });
    const answer = completion("");
    answer.json.choices[0].message.content = JSON.stringify({
      proposals: [
        {
          kind: "create_element",
          tempId: `new:p${calls}`,
          element: { type: "person", name: calls === 1 ? "Ada Brandt" : "Igor Stein" },
        },
      ],
      citations: [],
      message: "Eine neue Figur.",
    });
    return route.fulfill(answer);
  });
  const drawer = await openAssistant(page, world.id);
  await drawer
    .getByRole("button", { name: "Manuskriptbereich" })
    .or(drawer.getByRole("combobox", { name: "Manuskriptbereich" }))
    .click();
  await page.getByRole("option", { name: "den Kapiteln im Buch" }).click();
  await drawer.getByRole("button", { name: "Welt aktualisieren" }).click();

  const note = drawer.locator(".assistant-missing");
  const line = "„Der Nebel“, das ganze Kapitel (die KI war nicht erreichbar)";
  const expectPartialResult = async () => {
    // This waits for the end of the job, not for a reaction of the page: four parts, and the
    // server prepares each ticket in ~1.2 s on a busy Windows runner (D-CI-0a48-3).
    await expect(note).toContainText("Nicht alles wurde gelesen.", { timeout: 20_000 });
    await expect(note.getByRole("listitem")).toHaveText([line]);
    await expect(note).toContainText("„Weiter ab Teil 2“ behält, was davor gelesen wurde.");
    await expect(
      drawer.getByText("2 Vorschläge vorbereitet, aber nicht alles wurde gelesen."),
    ).toBeVisible();
    await expect(drawer.getByText("Ada Brandt").first()).toBeVisible();
    await expect(drawer.getByText("Igor Stein").first()).toBeVisible();
  };
  await expectPartialResult();
  expect(calls).toBe(4);
  const accessibility = await new AxeBuilder({ page }).include(".assistant-missing").analyze();
  expect(accessibility.violations).toEqual([]);

  await page.reload();
  await showAssistant(page);
  await expectPartialResult();
  expect(calls).toBe(4);
});

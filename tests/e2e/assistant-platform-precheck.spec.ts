import type { Locator, Page, TestInfo } from "@playwright/test";
import { createTestWorld, expect, test } from "./support/world-fixture";

// T-585: before a request goes out or the model download is offered, the page checks whether this
// device can run the model; and a page that ended while the model loaded does not start it again.
// The suite's Chromium has no WebGPU, so an init script stands in the adapter each case needs.

const NO_WEBGPU =
  "Die KI im Browser braucht WebGPU, und dieser Browser bietet es nicht an. Ein aktueller Browser mit WebGPU auf einem Gerät mit Grafikchip kann es.";
const TOO_LITTLE_MEMORY =
  "Die KI im Browser braucht rund 4 GB Grafikspeicher, und so viel steht ihr auf diesem Gerät nicht zur Verfügung. Auf einem Computer mit mehr Speicher kann sie laufen.";
const INTERRUPTED_REQUEST =
  "Die Seite wurde beendet, während die KI im Browser an dieser Anfrage gearbeitet hat.";
const INTERRUPTED_MODEL = "Die Seite wurde beendet, während das Modell geladen oder gerechnet hat.";
const COMPOSER = "Figur anlegen, Beziehung ändern, Timeline prüfen …";
const GB = 1 << 30;

type Limits = { maxBufferSize: number; maxStorageBufferBindingSize: number };
const ENOUGH: Limits = { maxBufferSize: GB, maxStorageBufferBindingSize: GB };

/** The adapter the page sees; null is a browser without navigator.gpu. */
async function adapter(page: Page, limits: Limits | null) {
  await page.addInitScript((found) => {
    const gpu = found && {
      requestAdapter: async () => ({ info: { vendor: "apple" }, limits: found }),
    };
    Object.defineProperty(Navigator.prototype, "gpu", { get: () => gpu ?? undefined });
  }, limits);
}

/** A hosted server, and the list of jobs the page asked it to create. */
async function hosted(page: Page, serverAi: boolean): Promise<string[]> {
  await page.addInitScript(() => localStorage.setItem("quiltor-assistant-engine", "webllm"));
  await page.route("**/api/capabilities", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({
      response,
      json: {
        ...body,
        instance: { ...body.instance, assistantInstall: false, clientAi: true, testHooks: false },
        user: { ...body.user, serverAi },
      },
    });
  });
  await page.route("**/api/assistant/status*", (route) =>
    route.fulfill({
      json: { ok: true, available: true, mode: "local", reason: "", chunks: 0, premium: serverAi },
    }),
  );
  const jobs: string[] = [];
  await page.route("**/api/assistant/jobs", (route) => {
    jobs.push(route.request().postData() ?? "");
    // Never answered: only whether the page asks is of interest here.
  });
  return jobs;
}

async function openAssistant(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "Lokalen Assistenten öffnen" }).click();
  // A side panel when wide, a sheet on a phone.
  const drawer = page.locator(".assistant-drawer");
  await expect(drawer).toBeVisible();
  return drawer;
}

async function seedHistory(page: Page, worldId: string, entry: object) {
  await page.addInitScript(
    ([key, value]) => {
      // A page before may have written its empty history.
      if ((localStorage.getItem(key) ?? "[]") === "[]") localStorage.setItem(key, value);
    },
    [`quiltor-assistant:${worldId}`, JSON.stringify([entry])],
  );
}

async function shoot(drawer: Locator, testInfo: TestInfo, name: string) {
  const path = testInfo.outputPath(`${name}.png`);
  await drawer.screenshot({ path });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

for (const { name, limits, notice } of [
  { name: "no WebGPU", limits: null, notice: NO_WEBGPU },
  {
    name: "too small a storage binding",
    limits: { ...ENOUGH, maxStorageBufferBindingSize: GB / 2 },
    notice: TOO_LITTLE_MEMORY,
  },
  {
    name: "too small a buffer",
    limits: { ...ENOUGH, maxBufferSize: GB / 8 },
    notice: TOO_LITTLE_MEMORY,
  },
]) {
  test(`${name}: the panel says so, offers no download and creates no job`, async ({
    page,
  }, testInfo) => {
    await adapter(page, limits);
    const jobs = await hosted(page, true);
    const world = await createTestWorld(page, "Vorabprüfung");
    const failed = { id: "e1", question: "Wer ist Ada?", applied: [], error: "Abgebrochen." };
    await seedHistory(page, world.id, failed);
    await page.goto(`/?world=${world.id}`);
    const drawer = await openAssistant(page);
    await expect(drawer.getByText(notice)).toBeVisible();
    await expect(drawer.getByRole("button", { name: "Modell herunterladen" })).toHaveCount(0);
    await expect(drawer.getByPlaceholder(COMPOSER)).toBeDisabled();
    await expect(drawer.getByRole("button", { name: "Welt aktualisieren" })).toBeDisabled();
    await expect(drawer.getByRole("button", { name: "Erneut versuchen" })).toBeDisabled();
    await shoot(drawer, testInfo, "blocked");
    expect(jobs).toEqual([]);

    // The server AI stays usable, and only her own click moves her there.
    await drawer.getByRole("radio", { name: "Server-KI" }).click();
    await drawer.getByPlaceholder(COMPOSER).fill("Wer ist Ada?");
    await drawer.getByRole("button", { name: "Nachricht senden" }).click();
    await expect.poll(() => jobs.length).toBe(1);
    expect(jobs[0]).not.toContain("webllm");
  });
}

test("enough of everything: the download is offered and nothing is held back", async ({ page }) => {
  await adapter(page, ENOUGH);
  await hosted(page, true);
  const world = await createTestWorld(page, "Genug Speicher");
  await page.goto(`/?world=${world.id}`);
  const drawer = await openAssistant(page);
  await expect(drawer.getByRole("button", { name: "Modell herunterladen" })).toBeVisible();
  await expect(drawer.getByPlaceholder(COMPOSER)).toBeEnabled();
  await expect(drawer.getByText(TOO_LITTLE_MEMORY)).toHaveCount(0);
});

test("a page ended while the model loaded: the next one says so and waits for a click", async ({
  page,
  context,
}, testInfo) => {
  await adapter(page, ENOUGH);
  await hosted(page, false);
  // The load hangs on its first request, so the page is left in the middle of it.
  const fetched: string[] = [];
  await context.route(/huggingface\.co|hf\.co|githubusercontent\.com/, (route) => {
    fetched.push(route.request().url());
  });
  const world = await createTestWorld(page, "Beendete Seite");
  await page.goto(`/?world=${world.id}`);
  let drawer = await openAssistant(page);
  await drawer.getByRole("button", { name: "Modell herunterladen" }).click();
  await expect.poll(() => fetched.length).toBeGreaterThan(0);

  // The job that page would have worked on, open on the server.
  const answers: { error?: { code: string; detail?: string } }[] = [];
  let failed = false;
  await page.route("**/api/assistant/job?*", (route) =>
    route.fulfill({
      json: {
        ok: true,
        id: "job-585",
        job: {
          id: "job-585",
          engine: "webllm",
          ...(failed
            ? {
                status: "failed",
                error: "engine_unavailable",
                engineError: { code: "engine_unavailable", detail: "page ended at work" },
              }
            : { status: "running" }),
        },
      },
    }),
  );
  await page.route("**/api/assistant/relay/resume?*", (route) =>
    route.fulfill({ json: { ok: true, engine: { kind: "webllm" } } }),
  );
  await page.route("**/api/assistant/relay/next?*", (route) =>
    failed
      ? route.fulfill({ status: 410, json: { ok: false } })
      : route.fulfill({
          json: {
            ok: true,
            request: {
              ticket: "t1",
              seq: 1,
              engine: { kind: "webllm" },
              payload: { messages: [] },
              limits: { maxOutputBytes: 262_144, answerBySeconds: 300 },
            },
          },
        }),
  );
  await page.route("**/api/assistant/relay/answer?*", async (route) => {
    answers.push(route.request().postDataJSON());
    failed = true;
    await route.fulfill({ json: { ok: true } });
  });
  await seedHistory(page, world.id, {
    id: "e1",
    question: "Wer ist Ada?",
    applied: [],
    jobId: "job-585",
  });
  const before = fetched.length;
  await page.reload();
  drawer = await openAssistant(page);
  await expect(drawer.getByText(INTERRUPTED_MODEL)).toBeVisible();
  await expect(drawer.getByText(INTERRUPTED_REQUEST)).toBeVisible();
  await expect(drawer.getByRole("button", { name: "Erneut versuchen" })).toBeEnabled();
  await shoot(drawer, testInfo, "interrupted");
  expect(answers).toHaveLength(1);
  expect(answers[0].error).toEqual({ code: "engine_unavailable", detail: "page ended at work" });
  expect(fetched.length).toBe(before);

  // Her own click loads it again, and the notice goes.
  await drawer.getByRole("button", { name: "Modell herunterladen" }).click();
  await expect.poll(() => fetched.length).toBeGreaterThan(before);
  await expect(drawer.getByText(INTERRUPTED_MODEL)).toHaveCount(0);
});

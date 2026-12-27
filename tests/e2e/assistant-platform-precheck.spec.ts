import type { Locator, Page, TestInfo } from "@playwright/test";
import { editor, hang, openEditor, type } from "./support/lost-answers";
import { createTestWorld, expect, test } from "./support/world-fixture";

// T-585: before a request goes out or the model download is offered, the page checks whether this
// device can run the model; and a page that ended while the model loaded does not start it again.
// The suite's Chromium has no WebGPU, so an init script stands in the adapter each case needs.

const NO_WEBGPU =
  "Die KI im Browser braucht WebGPU, und dieser Browser bietet es nicht an. Ein aktueller Browser mit WebGPU auf einem Gerät mit Grafikchip kann es.";
const TOO_LITTLE_MEMORY =
  "Der KI im Browser steht auf diesem Gerät nicht genug Speicher zur Verfügung. Auf einem Computer mit mehr Speicher kann sie laufen.";
const GPU_TOO_LIMITED =
  "Die KI im Browser braucht mehr Grafikfähigkeiten, als dieser Browser bereitstellt. In einem anderen aktuellen Browser auf diesem Gerät kann sie laufen.";
const INTERRUPTED_REQUEST =
  "Die Seite wurde unerwartet beendet, während die KI im Browser an dieser Anfrage gearbeitet hat.";
const INTERRUPTED_MODEL =
  "Die Seite wurde unerwartet beendet, während das Modell geladen oder gerechnet hat.";
const COMPOSER = "Figur anlegen, Beziehung ändern, Timeline prüfen …";
const GB = 1 << 30;
const MODEL_SOURCES = /huggingface\.co|hf\.co|githubusercontent\.com/;

type Limits = {
  maxBufferSize: number;
  maxStorageBufferBindingSize: number;
  maxStorageBuffersPerShaderStage?: number;
};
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
  {
    name: "too few storage buffers per shader stage",
    limits: { ...ENOUGH, maxStorageBuffersPerShaderStage: 9 },
    notice: GPU_TOO_LIMITED,
  },
]) {
  test(`${name}: the panel says so, offers no download and creates no job`, async ({
    page,
  }, testInfo) => {
    await adapter(page, limits);
    const jobs = await hosted(page, true);
    // world: reads no world content, an empty world is enough.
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

test("enough of everything: the download is offered, and sending waits for it", async ({
  page,
}) => {
  await adapter(page, ENOUGH);
  await hosted(page, true);
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, "Genug Speicher");
  await page.goto(`/?world=${world.id}`);
  const drawer = await openAssistant(page);
  await expect(drawer.getByRole("button", { name: "Modell herunterladen" })).toBeVisible();
  // No model on this device yet (T-288).
  await expect(drawer.getByPlaceholder(COMPOSER)).toBeDisabled();
  await expect(drawer.getByText(TOO_LITTLE_MEMORY)).toHaveCount(0);
});

/** The open job an earlier page left; returns what this page answers to its call. */
async function openJob(page: Page, worldId: string, answerBySeconds = 300) {
  const answers: { error?: { code: string; detail?: string } }[] = [];
  const job = () => ({
    id: "job-585",
    engine: "webllm",
    ...(answers.length
      ? { status: "failed", error: "engine_unavailable", engineError: answers[0].error }
      : { status: "running" }),
  });
  await page.route("**/api/assistant/job?*", (route) =>
    route.fulfill({ json: { ok: true, job: job() } }),
  );
  await page.route("**/api/assistant/relay/resume?*", (route) =>
    route.fulfill({ json: { ok: true, engine: { kind: "webllm" } } }),
  );
  const request = {
    ticket: "t1",
    seq: 1,
    engine: { kind: "webllm" },
    payload: { messages: [] },
    limits: { maxOutputBytes: 262_144, answerBySeconds },
  };
  await page.route("**/api/assistant/relay/next?*", (route) =>
    answers.length
      ? route.fulfill({ status: 410, json: { ok: false } })
      : route.fulfill({ json: { ok: true, request } }),
  );
  await page.route("**/api/assistant/relay/answer?*", async (route) => {
    answers.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true } });
  });
  await seedHistory(page, worldId, {
    id: "e1",
    question: "Wer ist Ada?",
    applied: [],
    jobId: "job-585",
  });
  return answers;
}

/** Opens the assistant and leaves the page in the middle of the model's load, which hangs. */
async function startLoading(page: Page, worldId: string): Promise<string[]> {
  const fetched: string[] = [];
  await page.context().route(MODEL_SOURCES, (route) => {
    fetched.push(route.request().url());
  });
  await adapter(page, ENOUGH);
  await hosted(page, false);
  await page.goto(`/?world=${worldId}`);
  const drawer = await openAssistant(page);
  await drawer.getByRole("button", { name: "Modell herunterladen" }).click();
  await expect.poll(() => fetched.length).toBeGreaterThan(0);
  return fetched;
}

test("a page killed while the model loaded: the next one says so and waits for a click", async ({
  page,
  context,
}, testInfo) => {
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, "Abgestürzte Seite");
  const fetched = await startLoading(page, world.id);
  // The renderer dies as it does when the system takes its memory: without a pagehide.
  const crashed = page.waitForEvent("crash");
  await page.goto("chrome://crash").catch(() => {});
  await crashed;

  const next = await context.newPage();
  await adapter(next, ENOUGH);
  await hosted(next, false);
  const answers = await openJob(next, world.id);
  const before = fetched.length;
  await next.goto(`/?world=${world.id}`);
  const drawer = await openAssistant(next);
  await expect(drawer.getByText(INTERRUPTED_MODEL)).toBeVisible();
  await expect(drawer.getByText(INTERRUPTED_REQUEST)).toBeVisible();
  // The load never finished, so there is no model to ask yet (T-288).
  await expect(drawer.getByRole("button", { name: "Erneut versuchen" })).toBeDisabled();
  await shoot(drawer, testInfo, "interrupted");
  expect(answers).toHaveLength(1);
  expect(answers[0].error).toEqual({ code: "engine_unavailable", detail: "page ended at work" });
  expect(fetched.length).toBe(before);

  // Her own click loads it again, and the notice goes.
  await drawer.getByRole("button", { name: "Modell herunterladen" }).click();
  await expect.poll(() => fetched.length).toBeGreaterThan(before);
  await expect(drawer.getByText(INTERRUPTED_MODEL)).toHaveCount(0);
});

test("an ordinary reload while the model loaded: the open job goes on (T-421)", async ({
  page,
}) => {
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, "Neu geladene Seite");
  await startLoading(page, world.id);
  const answers = await openJob(page, world.id);
  await page.reload();
  const drawer = await openAssistant(page);
  // The engine itself was asked: it finds no model on disk, for the load never finished.
  await expect.poll(() => answers.length).toBe(1);
  expect(answers[0].error).toEqual({ code: "engine_unavailable", detail: "model not loaded" });
  await expect(drawer.getByRole("button", { name: "Modell herunterladen" })).toBeVisible();
  await expect(drawer.getByText(INTERRUPTED_MODEL)).toHaveCount(0);
});

// T-576, T-585-F1: a request that cannot go on says why, and says so in time. What needs a model at
// work (the GPU falling silent in the middle of an answer) is held by unit tests, since no suite
// may load the 2.1 GB: ticketTime.test.ts and webllm.test.ts.

const MODEL_INDEX =
  "https://huggingface.co/mlc-ai/Qwen3-4B-q4f16_1-MLC/resolve/main/tensor-cache.json";

/** A page with an open job whose model lies on the device, by its index alone. */
async function openJobWithModel(page: Page, title: string, answerBySeconds: number) {
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, title);
  await adapterThatChanges(page);
  await hosted(page, false);
  await page.goto("/");
  await page.evaluate(async (url) => {
    const cache = await caches.open("webllm/model");
    await cache.put(url, new Response(JSON.stringify({ records: [] })));
  }, MODEL_INDEX);
  const answers = await openJob(page, world.id, answerBySeconds);
  return { answers, open: () => page.goto(`/?world=${world.id}`) };
}

type Gpu = "there" | "away" | "silent";
type PageWithGpu = typeof globalThis & { gpuNow?: Gpu };

/** A GPU that is there until `setGpu` says otherwise. */
async function adapterThatChanges(page: Page) {
  await page.addInitScript((limits) => {
    const requestAdapter = () => {
      const now = (globalThis as PageWithGpu).gpuNow ?? "there";
      if (now === "silent") return new Promise(() => {});
      return Promise.resolve(now === "away" ? null : { info: { vendor: "apple" }, limits });
    };
    Object.defineProperty(Navigator.prototype, "gpu", { get: () => ({ requestAdapter }) });
  }, ENOUGH);
}
const setGpu = (page: Page, gpu: Gpu) =>
  page.evaluate((now) => {
    (globalThis as PageWithGpu).gpuNow = now;
  }, gpu);

for (const { name, gpu, detail, words } of [
  {
    name: "a GPU that does not come back",
    gpu: "away" as const,
    detail: "the GPU has not come back yet",
    words: "Die Grafikkarte ist nicht rechtzeitig zurückgekommen, die Anfrage wurde nicht",
  },
  {
    name: "a browser that does not answer about its GPU",
    gpu: "silent" as const,
    detail: "the browser did not answer about the GPU",
    words: "Der Browser hat nicht geantwortet, ob die Grafikkarte bereit ist",
  },
]) {
  test(`${name}: the request ends in time with its reason (T-576)`, async ({ page }) => {
    // 155 s leave a load 5 s to begin; the wait for the GPU ends with them.
    const { answers, open } = await openJobWithModel(page, "Grafikkarte weg", 155);
    await page.context().route(MODEL_SOURCES, async (route) => {
      await setGpu(page, gpu);
      await route.abort();
    });
    await open();
    const drawer = await openAssistant(page);
    await expect.poll(() => answers.length, { timeout: 25_000 }).toBe(1);
    expect(answers[0].error).toEqual({ code: "engine_unavailable", detail });
    await expect(drawer.getByText(words)).toBeVisible();
    await expect(drawer.getByRole("button", { name: "Erneut versuchen" })).toBeEnabled();
  });
}

test("a model load that never answers ends, and the panel offers it again (T-576)", async ({
  page,
}) => {
  await page.clock.install();
  const { answers, open } = await openJobWithModel(page, "Modell hängt", 155);
  const asked: string[] = [];
  await page.context().route(MODEL_SOURCES, (route) => {
    asked.push(route.request().url());
  });
  await open();
  const drawer = await openAssistant(page);
  await expect.poll(() => asked.length).toBeGreaterThan(0);
  await page.clock.fastForward(91_000);
  await expect.poll(() => answers.length).toBe(1);
  expect(answers[0].error).toEqual({
    code: "engine_unavailable",
    detail: "the model load did not answer",
  });
  await expect(
    drawer.getByText("Der Browser hat beim Laden des Modells nicht mehr reagiert. Lade es noch"),
  ).toBeVisible();
  await expect(
    drawer.getByText("nicht mehr reagiert, die Anfrage wurde nicht beantwortet"),
  ).toBeVisible();
  const before = asked.length;
  await drawer.getByRole("button", { name: "Modell herunterladen" }).click();
  await expect.poll(() => asked.length).toBeGreaterThan(before);
});

/** An open job on the server whose state the test sets; null is a lost connection. */
async function openServerJob(page: Page, title: string) {
  // world: reads no world content, an empty world is enough.
  const world = await createTestWorld(page, title);
  const job = { status: "running" as string | null };
  await adapter(page, ENOUGH);
  await hosted(page, true);
  await page.route("**/api/assistant/job?*", (route) => {
    if (job.status === null) return route.abort("connectionreset");
    const done = job.status === "completed";
    const result = { ok: true, message: "Ada wohnt am Hafen.", proposals: [], sources: [] };
    return route.fulfill({
      json: {
        ok: true,
        job: { id: "job-585", status: job.status, ...(done ? { result } : {}) },
      },
    });
  });
  await seedHistory(page, world.id, {
    id: "e1",
    question: "Wo wohnt Ada?",
    applied: [],
    jobId: "job-585",
  });
  await page.goto(`/?world=${world.id}`);
  return { job, drawer: await openAssistant(page) };
}

for (const { name, status, words } of [
  {
    name: "a job that waits for a place says so (T-585, N13)",
    status: "queued",
    words: "Deine Anfrage wartet, bis andere Anfragen auf diesem Server fertig sind.",
  },
  {
    name: "a connection lost while the job runs is shown (T-585, C17)",
    status: null,
    words: "Der Server ist gerade nicht erreichbar. Quiltor versucht es weiter",
  },
]) {
  test(`${name}, and the answer still comes`, async ({ page }, testInfo) => {
    const { job, drawer } = await openServerJob(page, "Offener Auftrag");
    await expect(drawer.getByRole("button", { name: "Anfrage abbrechen" })).toBeVisible();
    await expect(drawer.getByText(words)).toHaveCount(0);
    job.status = status;
    await expect(drawer.getByText(words)).toBeVisible({ timeout: 15_000 });
    await shoot(drawer, testInfo, "waiting");
    job.status = "running";
    await expect(drawer.getByText(words)).toHaveCount(0);
    job.status = "completed";
    await expect(drawer.getByText("Ada wohnt am Hafen.")).toBeVisible();
  });
}

test("a save that never returns ends the request with a retry (T-585, N11)", async ({ page }) => {
  await page.clock.install();
  await adapter(page, ENOUGH);
  const jobs = await hosted(page, true);
  await page.addInitScript(() => localStorage.setItem("quiltor-assistant-engine", "server"));
  await openEditor(page);
  await hang(page);
  await type(page, " A");
  await expect(editor(page)).toHaveText("Eins A");
  const drawer = await openAssistant(page);
  await drawer.getByPlaceholder(COMPOSER).fill("Wer ist Ada?");
  await drawer.getByRole("button", { name: "Nachricht senden" }).click();
  await expect(drawer.getByRole("button", { name: "Anfrage abbrechen" })).toBeVisible();
  await page.clock.fastForward(46_000);
  await expect(
    drawer.getByText("Deine letzten Änderungen sind noch nicht gespeichert, deshalb wurde die"),
  ).toBeVisible();
  await expect(drawer.getByRole("button", { name: "Erneut versuchen" })).toBeEnabled();
  expect(jobs).toEqual([]);
});

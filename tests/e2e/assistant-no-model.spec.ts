import type { Page } from "@playwright/test";
import { openEditor } from "./support/lost-answers";
import { expect, test } from "./support/world-fixture";

// T-288: what cannot answer yet. Where a step leads to a model, the area below the assistant's
// status is veiled and the status names the step; where none does, nothing is veiled and only what
// sends is locked (D-818). Three cases, each photographed compact and
// wide, light and dark.

const SIZES = { compact: { width: 390, height: 844 }, wide: { width: 1280, height: 800 } };
const SCHEMES = ["light", "dark"] as const;
const VEILED = [".assistant-world-update", ".assistant-messages", ".assistant-drawer footer"];

async function adapter(page: Page, present: boolean) {
  await page.addInitScript((found) => {
    const limits = { maxBufferSize: 2 ** 30, maxStorageBufferBindingSize: 2 ** 30 };
    const gpu = found && {
      requestAdapter: async () => ({ info: { vendor: "apple" }, limits }),
    };
    Object.defineProperty(Navigator.prototype, "gpu", { get: () => gpu ?? undefined });
  }, present);
}

type Case = {
  name: string;
  gpu: boolean;
  instance: Record<string, unknown>;
  serverAi: boolean;
  status: Record<string, unknown>;
  stored?: string;
  /** No step leads to a model. */
  noWay?: boolean;
};

const HOSTED = { assistantInstall: false, clientAi: true, testHooks: false };
const CASES: Case[] = [
  {
    name: "browser-model-not-loaded",
    gpu: true,
    instance: HOSTED,
    serverAi: true,
    status: { available: true, reason: "" },
    stored: "webllm",
  },
  {
    name: "no-local-model",
    gpu: false,
    instance: { assistantInstall: true, clientAi: false, testHooks: false },
    serverAi: true,
    status: { available: false, installed: false, reason: "Kein lokales Modell installiert." },
  },
  {
    name: "no-ai-available",
    noWay: true,
    gpu: false,
    instance: HOSTED,
    serverAi: false,
    status: { available: true, reason: "" },
  },
];

async function serve(page: Page, setting: Case) {
  await adapter(page, setting.gpu);
  if (setting.stored)
    await page.addInitScript(
      (value) => localStorage.setItem("quiltor-assistant-engine", value),
      setting.stored,
    );
  await page.route("**/api/capabilities", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({
      response,
      json: {
        ...body,
        instance: { ...body.instance, ...setting.instance },
        user: { ...body.user, serverAi: setting.serverAi },
      },
    });
  });
  await page.route("**/api/assistant/status*", (route) =>
    route.fulfill({
      json: {
        ok: true,
        mode: "local",
        chunks: 0,
        premium: setting.serverAi,
        ...setting.status,
      },
    }),
  );
}

for (const setting of CASES) {
  for (const [size, viewport] of Object.entries(SIZES)) {
    for (const scheme of SCHEMES) {
      test(`${setting.name}, ${size}, ${scheme}: ${setting.noWay ? "only sending is locked" : "only the next step can be used"}`, async ({
        page,
      }, testInfo) => {
        await page.setViewportSize(viewport);
        await page.emulateMedia({ colorScheme: scheme });
        await serve(page, setting);
        await openEditor(page);
        await page.getByRole("button", { name: "Lokalen Assistenten öffnen" }).click();
        const picture = testInfo.outputPath(`${setting.name}-${size}-${scheme}.png`);
        const shoot = async () => {
          await page.locator(".assistant-drawer").screenshot({ path: picture });
          await testInfo.attach("drawer", { path: picture, contentType: "image/png" });
        };

        if (setting.noWay) {
          // No step leads to a model: nothing is veiled, only what sends is locked (D-818).
          await expect(page.getByText(/braucht WebGPU/)).toBeVisible();
          for (const selector of VEILED) {
            await expect(page.locator(selector)).not.toHaveClass(/material-veiled/);
          }
          await expect(page.getByRole("button", { name: "Nachricht senden" })).toBeDisabled();
          await shoot();
          return;
        }

        const next = page.getByRole("group", { name: "Nächster Schritt" });
        await expect(next).toBeVisible();
        for (const selector of VEILED) {
          await expect(page.locator(selector)).toHaveClass(/material-veiled/);
          await expect(page.locator(selector)).toHaveCSS("opacity", "1");
          await expect(page.locator(selector)).not.toHaveAttribute("inert", "");
        }
        await expect(next).toHaveCSS("opacity", "1");
        await expect(page.getByPlaceholder(/./).last()).toHaveCSS("opacity", "0.55");
        await expect(page.getByRole("button", { name: "Nachricht senden" })).toBeDisabled();
        await shoot();
      });
    }
  }
}

test("the model goes away while a list is open on a compact screen (D-830)", async ({ page }) => {
  await page.setViewportSize(SIZES.compact);
  await serve(page, { ...CASES[1], status: { available: true, installed: true, reason: "" } });
  let gone = false;
  await page.route("**/api/assistant/status*", (route) =>
    gone
      ? route.fulfill({
          json: { ok: true, mode: "local", chunks: 0, premium: true, ...CASES[1].status },
        })
      : route.fallback(),
  );
  await openEditor(page);
  await page.getByRole("button", { name: "Lokalen Assistenten öffnen" }).click();
  await page.getByRole("combobox", { name: "Manuskriptbereich", exact: true }).click();
  await expect(page.getByRole("listbox")).toBeVisible();

  gone = true;
  // The drawer asks again when the window gets the focus.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect(page.getByRole("group", { name: "Nächster Schritt" })).toBeFocused();
});

test("the note keeps the focus when the lock goes (F-N23s6-5)", async ({ page }) => {
  await serve(page, { ...CASES[1], status: { available: true, installed: true, reason: "" } });
  let gone = true;
  await page.route("**/api/assistant/status*", (route) =>
    gone
      ? route.fulfill({
          json: { ok: true, mode: "local", chunks: 0, premium: true, ...CASES[1].status },
        })
      : route.fallback(),
  );
  await openEditor(page);
  await page.getByRole("button", { name: "Lokalen Assistenten öffnen" }).click();
  const note = page.getByRole("group", { name: "Nächster Schritt" });
  await note.focus();

  gone = false;
  // The drawer asks again when the window gets the focus.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(note).toHaveCount(0);
  await expect(page.locator(".assistant-status")).toBeFocused();
});

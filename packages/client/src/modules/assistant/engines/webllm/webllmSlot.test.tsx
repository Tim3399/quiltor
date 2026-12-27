import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../../../i18n";

const engine = vi.hoisted(() => ({
  imports: 0,
  cached: false,
  start: vi.fn(() => new Promise(() => {})),
  deletion: undefined as (() => void) | undefined,
}));

// The package's script cannot be fetched the first time, as with a connection that is gone.
vi.mock("@mlc-ai/web-llm", async () => {
  engine.imports += 1;
  if (engine.imports === 1) throw new Error("Failed to fetch dynamically imported module");
  return {
    prebuiltAppConfig: { model_list: [] },
    hasModelInCache: async () => engine.cached,
    deleteModelAllInfoInCache: () =>
      new Promise<void>((done) => {
        engine.deletion = done;
      }),
    CreateWebWorkerMLCEngine: engine.start,
  };
});

import { WEBLLM_SLOT } from "./webllmSlot";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the engine's package (F-N23s9-2)", () => {
  it("is fetched again by the next download after its import failed", async () => {
    vi.stubGlobal(
      "Worker",
      class {
        terminate() {}
      },
    );
    const Panel = WEBLLM_SLOT.Panel as ComponentType;
    render(
      <I18nProvider>
        <Panel />
      </I18nProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Modell herunterladen" }));
    await waitFor(() => expect(engine.start).toHaveBeenCalledTimes(1));
    expect(engine.imports).toBe(2);
  });
});

describe("the slot of the in-browser engine", () => {
  it("says that the model is being removed while that runs (F-676s6-3)", async () => {
    engine.cached = true;
    // A store of its own, with the texts its panel reads.
    vi.resetModules();
    await import("../../../../test/setup");
    const { WEBLLM_SLOT: slot } = await import("./webllmSlot");
    const { I18nProvider: Texts } = await import("../../../../i18n");
    const told = vi.fn();
    slot.removing.subscribe(told);
    const { Panel } = slot;
    render(
      <Texts>
        <Panel />
      </Texts>,
    );
    const button = await screen.findByRole("button", { name: "Modell entfernen" });
    expect(slot.removing.get()).toBe(false);
    told.mockClear();
    fireEvent.click(button);
    expect(told).toHaveBeenCalled();
    expect(slot.removing.get()).toBe(true);
    await waitFor(() => expect(engine.deletion).toBeTypeOf("function"));
    engine.deletion?.();
    await waitFor(() => expect(slot.removing.get()).toBe(false));
  });
});

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../../../i18n";

const engine = vi.hoisted(() => ({ imports: 0, start: vi.fn(() => new Promise(() => {})) }));

// The package's script cannot be fetched the first time, as with a connection that is gone.
vi.mock("@mlc-ai/web-llm", async () => {
  engine.imports += 1;
  if (engine.imports === 1) throw new Error("Failed to fetch dynamically imported module");
  return {
    prebuiltAppConfig: { model_list: [] },
    hasModelInCache: async () => false,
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

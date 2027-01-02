import { describe, expect, it } from "vitest";
import { quiltorClient } from "../../../platform";
import { availableEngines } from "./choice";
import { createCloudSlot } from "./cloud/cloudSlot";
import { ALL_PROVIDERS, offeredProviders } from "./cloud/profiles";
import { clientEngineSlots } from "./registry";
import { MODEL_ID } from "./webllm/webllmRuntime";

// Without the premium role, where a client engine stands in for the server AI (D-205).
function offered(testHooks: boolean | undefined) {
  const slots = clientEngineSlots({ testHooks });
  return {
    slots,
    engines: availableEngines({
      serverAi: false,
      clientAi: true,
      webgpu: false,
      ownComputer: false,
      slots,
    }),
  };
}

describe("an own key on offer (T-264)", () => {
  it("is not offered before a provider was tried with a real key", () => {
    for (const testHooks of [undefined, false]) {
      const { slots, engines } = offered(testHooks);
      expect(slots.cloud).toBeUndefined();
      expect(engines).toEqual([]);
    }
    expect(offeredProviders).toEqual([]);
    expect(clientEngineSlots({ clientAi: true }).cloud).toBeUndefined();
    expect(clientEngineSlots(null).cloud).toBeUndefined();
  });

  it("is offered for all three providers with testHooks", () => {
    const { slots, engines } = offered(true);
    const wires = ALL_PROVIDERS.map((provider) => {
      quiltorClient.platform.preferences.set("quiltor-assistant-provider", provider);
      return (
        clientEngineSlots({ testHooks: true }) === slots && createCloudSlot(ALL_PROVIDERS).wire()
      );
    });
    quiltorClient.platform.preferences.remove("quiltor-assistant-provider");
    expect(wires).toEqual([
      { kind: "cloud", provider: "openai", grammar: false, model: "gpt-6-luna" },
      { kind: "cloud", provider: "openrouter", grammar: false, model: "openai/gpt-6-luna" },
      { kind: "cloud", provider: "anthropic", grammar: true, model: "claude-haiku-5-5" },
    ]);
    expect(engines).toEqual(["cloud"]);
  });

  it("offers each operating mode its engines (D-205, T-275 Nachtrag 3)", () => {
    const slots = clientEngineSlots({ testHooks: true, clientAi: true });
    const offer = { clientAi: true, webgpu: true, slots };
    // On a computer of one's own: the model there, nothing else.
    expect(availableEngines({ ...offer, serverAi: true, ownComputer: true })).toEqual(["server"]);
    // Hosted with the premium role: the server AI and the browser engines.
    expect(availableEngines({ ...offer, serverAi: true, ownComputer: false })).toEqual([
      "server",
      "webllm",
      "cloud",
    ]);
    // Hosted without it: the browser engines only.
    expect(availableEngines({ ...offer, serverAi: false, ownComputer: false })).toEqual([
      "webllm",
      "cloud",
    ]);
  });
});

describe("in-browser engine registration (T-61 part 7)", () => {
  it("registers the webllm slot only with instance.clientAi", () => {
    expect(clientEngineSlots({ clientAi: true }).webllm?.wire()).toEqual({
      kind: "webllm",
      grammar: true,
      model: MODEL_ID,
    });
    expect(clientEngineSlots({ clientAi: false }).webllm).toBeUndefined();
    expect(clientEngineSlots({ clientAi: true, testHooks: true }).cloud).toBeDefined();
  });
});

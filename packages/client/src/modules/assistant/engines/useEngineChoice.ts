import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { quiltorClient } from "../../../platform";
import { useInstanceCapabilities, useUserCapabilities } from "../../../shared/capabilities";
import { availableEngines, effectiveEngine, readEngineChoice, writeEngineChoice } from "./choice";
import { type ClientEngineSlot, type ClientEngineSlots, clientEngineSlots } from "./registry";
import type { AssistantEngineKind } from "./types";
import { gpuSnapshot, subscribeGpu, watchGpu } from "./webllm/gpuPage";
import { platformVerdict } from "./webllm/platformCheck";

export type EngineChoice = {
  /** The engines this user can pick, in display order. */
  available: AssistantEngineKind[];
  /** The engine a new job runs on. */
  engine: AssistantEngineKind;
  /** The browser engine's slot when one is chosen, else null. */
  slot: ClientEngineSlot | null;
  /**
   * A hosted server offers the in-browser engine, but this browser has no hardware WebGPU for
   * it (Safari, Firefox, an older device). False while the probe has not answered yet.
   */
  browserUnsupported: boolean;
  /** The browser engine could be offered, and the browser has not yet said whether it can run. */
  probing: boolean;
  /** The reason for `browserUnsupported`: WebGPU is there, but the model does not fit (T-585). */
  tooLittleMemory: boolean;
  /** The browser's GPU limits are below what the engine asks for (D-585-5). */
  gpuTooLimited: boolean;
  /**
   * She chose an engine that cannot run here, or that is not known to be on offer yet, and the
   * choice stays: nothing is sent, and only she can switch to another one.
   */
  blocked: boolean;
  /**
   * Nothing can be sent: the browser engine cannot run here, or has not been checked yet, and
   * she has no other engine or chose this one; or only an own key is on offer and she has not
   * chosen it.
   */
  unsendable: boolean;
  choose(kind: AssistantEngineKind): void;
  /** The engine and slot as stored right now; for code that runs outside a render. */
  current(): { engine: AssistantEngineKind; slot: ClientEngineSlot | null; unsendable: boolean };
};

/**
 * The engine choice of the status view. `serverAiFallback` is what the assistant status says
 * when the capabilities do not (an older server). `override` is for tests; the app uses the
 * registry the engine parts fill, as far as the instance's capabilities allow.
 */
export function useEngineChoice(
  serverAiFallback = true,
  override?: ClientEngineSlots,
): EngineChoice {
  const instance = useInstanceCapabilities();
  const slots = override ?? clientEngineSlots(instance);
  const serverAi = useUserCapabilities().serverAi ?? serverAiFallback;
  const clientAi = instance?.clientAi === true;
  const ownComputer = instance?.assistantInstall === true;
  const preferences = quiltorClient.platform.preferences;
  const [stored, setStored] = useState(() => readEngineChoice(preferences));
  // A hardware adapter: "gpu" in navigator also holds for a software one. One state for the
  // page, asked only where the browser engine could be offered, and again while it is missing
  // (T-448). null until it answers, so no note about a missing WebGPU flashes up meanwhile.
  const gpu = useSyncExternalStore(subscribeGpu, gpuSnapshot, gpuSnapshot);
  const verdict = gpu === null ? null : platformVerdict(gpu);
  const webgpu = verdict === null ? null : verdict === "ok" || verdict === "unknown";
  const offerable = !ownComputer && clientAi && Boolean(slots.webllm);
  useEffect(() => (offerable ? watchGpu() : undefined), [offerable]);
  const available = useMemo(
    () => availableEngines({ serverAi, clientAi, webgpu: webgpu === true, ownComputer, slots }),
    [serverAi, clientAi, webgpu, ownComputer, slots],
  );
  const browserUnsupported = !ownComputer && clientAi && Boolean(slots.webllm) && webgpu === false;
  // Only an explicitly stored choice is kept: no other engine takes its place behind her back.
  // The browser engine is kept until it is known that it can run: while the capabilities are not
  // loaded (or what stands in for them says nothing about `clientAi`) and while the WebGPU probe
  // has not answered, a missing engine is no reason to send her text to the server (D-T-275-F5).
  // An own key is kept while the capabilities are not loaded (T-264-F1). A computer of one's own
  // is the one case where the server is the only engine, and the capabilities say so as soon as
  // they are there.
  const unknown = !ownComputer && (instance === null || instance.clientAi === undefined);
  const unsupported = clientAi && Boolean(slots.webllm) && webgpu !== true;
  const kept =
    (stored === "webllm" && !ownComputer && (unknown || unsupported)) ||
    (stored === "cloud" && unknown)
      ? stored
      : null;
  const engine = effectiveEngine(stored, available, kept);
  const choose = useCallback(
    (kind: AssistantEngineKind) => {
      writeEngineChoice(preferences, kind);
      setStored(kind);
    },
    [preferences],
  );
  const slot = engine === "server" ? null : (slots[engine] ?? null);
  const blocked = kept !== null && engine === kept;
  const undecided = available.length > 0 || (offerable && webgpu !== true);
  const unsendable = blocked || (undecided && !available.includes(engine));
  const current = useCallback(() => {
    const now = effectiveEngine(readEngineChoice(preferences), available, kept);
    return {
      engine: now,
      slot: now === "server" ? null : (slots[now] ?? null),
      // Read from the choice of this moment, like the engine: the drawer may just have changed it.
      unsendable: now === kept || (undecided && !available.includes(now)),
    };
  }, [available, kept, preferences, slots, undecided]);
  return {
    available,
    engine,
    slot,
    browserUnsupported,
    probing: offerable && webgpu === null,
    tooLittleMemory: verdict === "too-little-memory",
    gpuTooLimited: verdict === "gpu-too-limited",
    blocked,
    unsendable,
    choose,
    current,
  };
}

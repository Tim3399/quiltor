import type { AssistantEngineKind } from "./engines/types";

/**
 * What the assistant can do right now (T-288, D-824). Worked out here and nowhere else:
 * `ready` answers; `checking` is still asking the browser; `working` installs or loads a model
 * and there is nothing to do but wait; `removing` deletes it, and its panel alone says so;
 * `step` has a next step here; `none` has no way here.
 * Everything that sends is locked in all but `ready`; `working`, `removing` and `step` veil.
 */
export type AssistantState = "ready" | "checking" | "working" | "removing" | "step" | "none";

/** What each state does to the drawer. A new state has to say it here. */
export const STATE_LOCKS: Record<AssistantState, { veil: boolean; send: boolean }> = {
  ready: { veil: false, send: false },
  checking: { veil: false, send: true },
  working: { veil: true, send: true },
  removing: { veil: true, send: true },
  step: { veil: true, send: true },
  none: { veil: false, send: true },
};

export interface AssistantFacts {
  engine: AssistantEngineKind;
  /** The engines that can be picked. */
  available: AssistantEngineKind[];
  /** A browser engine that is chosen but cannot send: not checked yet, or not able to run. */
  unsendable: boolean;
  browserUnsupported: boolean;
  /** The browser has not yet said whether it has a GPU. */
  probing: boolean;
  /** Null while the server has not answered. */
  status: { available: boolean; installed?: boolean } | null;
  /** The account may use the server's assistant. */
  serverAi: boolean;
  /** The server's AI is an outside provider she has not agreed to yet (T-713). */
  consentMissing?: boolean;
  /** The chosen browser engine has no model on this device. */
  modelUnready: boolean;
  downloading: boolean;
  removing: boolean;
  installing: boolean;
  /** Only the server's operator can give it a model; null while the server has not said. */
  operatorInstalls: boolean | null;
}

export function assistantState(facts: AssistantFacts): AssistantState {
  const { engine, available, status, serverAi, installing } = facts;
  const serverAnswers = serverAi && status?.available !== false;
  // Whether the server's model can still come by something she does or waits for here.
  const serverCanCome =
    status?.available !== false ||
    status.installed === true ||
    installing ||
    !facts.operatorInstalls;

  if (engine === "server") {
    // The step is the notice above, whatever else the server still needs.
    if (serverAi && facts.consentMissing) return "step";
    if (serverAnswers) return "ready";
    if (facts.probing) return "checking";
    if (available.some((kind) => kind !== "server")) return "step";
    if (!serverAi || !serverCanCome) return "none";
    // Whether there is a step here depends on who installs: not known yet.
    if (status?.available === false && !status.installed && !installing) {
      if (facts.operatorInstalls === null) return "checking";
    }
    return installing ? "working" : "step";
  }
  if (facts.unsendable) {
    // Not known yet, be it the GPU or what this server offers.
    if (facts.probing || !facts.browserUnsupported) return "checking";
    const another = available.includes("cloud") || (available.includes("server") && serverCanCome);
    return another ? "step" : "none";
  }
  if (facts.modelUnready) {
    if (facts.downloading) return "working";
    return facts.removing ? "removing" : "step";
  }
  return "ready";
}

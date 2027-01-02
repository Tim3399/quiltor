import { describe, expect, it } from "vitest";
import {
  type AssistantFacts,
  type AssistantState,
  assistantState,
  STATE_LOCKS,
} from "./assistantState";

const server: AssistantFacts = {
  engine: "server",
  available: ["server"],
  unsendable: false,
  browserUnsupported: false,
  probing: false,
  status: { available: true, installed: true },
  serverAi: true,
  modelUnready: false,
  downloading: false,
  removing: false,
  installing: false,
  operatorInstalls: false,
};
const browser: AssistantFacts = { ...server, engine: "webllm", available: ["server", "webllm"] };
const down = { available: false, installed: false };
const noServer = { serverAi: false, available: [] };

const STATES: [string, AssistantFacts, AssistantState][] = [
  ["a server that answers", server, "ready"],
  ["the status not there yet", { ...server, status: null }, "ready"],
  ["a browser model on this device", browser, "ready"],
  ["a browser model not loaded", { ...browser, modelUnready: true }, "step"],
  ["a browser model loading", { ...browser, modelUnready: true, downloading: true }, "working"],
  ["a browser model being removed", { ...browser, modelUnready: true, removing: true }, "removing"],
  ["no local model, installable here", { ...server, status: down }, "step"],
  [
    "no local model, and not said yet who installs",
    { ...server, status: down, operatorInstalls: null },
    "checking",
  ],
  ["an installation running", { ...server, status: down, installing: true }, "working"],
  [
    "a hosted model that is down",
    { ...server, status: { available: false, installed: true }, operatorInstalls: true },
    "step",
  ],
  [
    "a model only the operator installs",
    { ...server, status: down, operatorInstalls: true },
    "none",
  ],
  [
    "the same while the GPU is asked",
    { ...server, status: down, operatorInstalls: true, probing: true },
    "checking",
  ],
  ["no premium and no engine", { ...server, ...noServer }, "none"],
  ["no premium while the GPU is asked", { ...server, ...noServer, probing: true }, "checking"],
  [
    "no premium, a browser engine to switch to",
    { ...server, serverAi: false, available: ["webllm"] },
    "step",
  ],
  [
    "a stored browser choice, not checked yet",
    { ...browser, unsendable: true, probing: true, available: ["server"] },
    "checking",
  ],
  [
    "a stored browser choice, capabilities not there",
    { ...browser, unsendable: true, available: ["server"] },
    "checking",
  ],
  [
    "a stored browser choice without WebGPU, the server answers",
    { ...browser, unsendable: true, browserUnsupported: true, available: ["server"] },
    "step",
  ],
  [
    "the same with a model only the operator installs",
    {
      ...browser,
      unsendable: true,
      browserUnsupported: true,
      available: ["server"],
      status: down,
      operatorInstalls: true,
    },
    "none",
  ],
];

describe("assistantState (D-824)", () => {
  it.each(STATES)("%s", (_name, facts, state) => {
    expect(assistantState(facts)).toBe(state);
  });
});

// Every value of every input. A new input is a type error here until it has its values.
const bools = [false, true];
const INPUTS: { [Key in keyof AssistantFacts]-?: AssistantFacts[Key][] } = {
  engine: ["server", "webllm", "cloud"],
  available: [[], ["server"], ["webllm"], ["server", "webllm"]],
  unsendable: bools,
  browserUnsupported: bools,
  probing: bools,
  status: [null, { available: true }, { available: false, installed: true }, down],
  serverAi: bools,
  consentMissing: bools,
  modelUnready: bools,
  downloading: bools,
  removing: bools,
  installing: bools,
  operatorInstalls: [null, false, true],
};

const onServer = (f: AssistantFacts) => f.engine === "server";
const off = (f: AssistantFacts) => f.status?.available === false;
/** The server's model is missing and nothing she does or waits for brings it. */
const beyondReach = (f: AssistantFacts) =>
  off(f) && !f.status?.installed && !f.installing && f.operatorInstalls === true;
const elsewhere = (f: AssistantFacts) => f.available.some((kind) => kind !== "server");

// D-824 as a decision table: the first line that holds decides.
const RULES: [(f: AssistantFacts) => boolean, AssistantState][] = [
  [(f) => onServer(f) && f.serverAi && f.consentMissing === true, "step"],
  [(f) => onServer(f) && f.serverAi && !off(f), "ready"],
  [(f) => onServer(f) && f.probing, "checking"],
  [(f) => onServer(f) && elsewhere(f), "step"],
  [(f) => onServer(f) && (!f.serverAi || beyondReach(f)), "none"],
  [
    (f) =>
      onServer(f) && off(f) && !f.status?.installed && !f.installing && f.operatorInstalls === null,
    "checking",
  ],
  [(f) => onServer(f) && f.installing, "working"],
  [onServer, "step"],
  [(f) => f.unsendable && (f.probing || !f.browserUnsupported), "checking"],
  [(f) => f.unsendable && f.available.includes("server") && !beyondReach(f), "step"],
  [(f) => f.unsendable, "none"],
  [(f) => f.modelUnready && f.downloading, "working"],
  [(f) => f.modelUnready && f.removing, "removing"],
  [(f) => f.modelUnready, "step"],
  [() => true, "ready"],
];

function everyCombination(): AssistantFacts[] {
  let rows: Record<string, unknown>[] = [{}];
  for (const [key, values] of Object.entries(INPUTS))
    rows = rows.flatMap((row) => (values as unknown[]).map((value) => ({ ...row, [key]: value })));
  return rows as unknown as AssistantFacts[];
}

describe("assistantState over the product of its inputs (F-N23s5-6)", () => {
  it("follows the table in every combination and reaches every state", () => {
    const reached = new Set<AssistantState>();
    const wrong = everyCombination().filter((facts) => {
      const state = assistantState(facts);
      reached.add(state);
      return state !== RULES.find(([holds]) => holds(facts))?.[1];
    });
    expect(wrong.slice(0, 3)).toEqual([]);
    expect([...reached].sort()).toEqual(Object.keys(STATE_LOCKS).sort());
  });

  it("veils and locks by state", () => {
    expect(STATE_LOCKS).toEqual({
      ready: { veil: false, send: false },
      checking: { veil: false, send: true },
      working: { veil: true, send: true },
      removing: { veil: true, send: true },
      step: { veil: true, send: true },
      none: { veil: false, send: true },
    });
  });
});

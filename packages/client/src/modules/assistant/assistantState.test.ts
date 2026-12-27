import { describe, expect, it } from "vitest";
import { type AssistantFacts, type AssistantState, assistantState } from "./assistantState";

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

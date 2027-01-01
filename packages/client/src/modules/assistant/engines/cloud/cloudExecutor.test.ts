import { describe, expect, it, vi } from "vitest";
import type {
  AssistantProviderGateway,
  ProviderAnswer,
  ProviderProfileId,
} from "../../../../platform";
import { createCloudExecutor } from "./cloudExecutor";
import { THINKING_ROOM } from "./dialect";
import { anthropicSchema } from "./messagesDialect";
import { ALL_PROVIDERS, CLOUD_PROFILES } from "./profiles";
import shapes from "./recordedShapes.json";

const KEY = "key-of-the-test-0123";
const SCHEMA = {
  type: "object",
  required: ["steps"],
  properties: {
    steps: { type: "array", minItems: 2, maxItems: 8, items: { type: "string", pattern: "^new:" } },
    note: { type: "string" },
  },
};
/** What the relay hands out (see the server's relay engine). */
const PAYLOAD = {
  model: "local",
  stream: false,
  temperature: 0.2,
  max_tokens: 900,
  messages: [
    { role: "system", content: "Du hilfst einer Autorin." },
    { role: "user", content: "Wer ist Ada?" },
  ],
  response_format: {
    type: "json_schema",
    json_schema: { name: "r", strict: true, schema: SCHEMA },
  },
};

type Recorded = { status: number; body: unknown };
const answered = ({ status, body }: Recorded): ProviderAnswer => ({ kind: "answer", status, body });

function setUp(
  provider: ProviderProfileId,
  answers: ProviderAnswer[],
  { key = KEY as string | null, ownModel = "" } = {},
) {
  const callProvider = vi.fn<AssistantProviderGateway["callProvider"]>(
    async () => answers.shift() ?? { kind: "network" },
  );
  const executor = createCloudExecutor(
    {
      getState: () => ({ provider, key: null, ownModel }),
      access: (id) => ({
        key,
        model: ownModel || CLOUD_PROFILES[id].defaultModel,
        ownModel: Boolean(ownModel),
      }),
    },
    { callProvider },
  );
  const signal = new AbortController().signal;
  return {
    run: (limits?: { answerBySeconds: number; provider?: string }) =>
      executor.execute(PAYLOAD, signal, limits),
    sent: (call = 0) => JSON.parse(callProvider.mock.calls[call][1].body),
    callProvider,
  };
}

describe("an own key's engine (T-264)", () => {
  it.each(ALL_PROVIDERS)("reads the recorded answer of %s", async (provider) => {
    const { run, callProvider } = setUp(provider, [answered(shapes[provider].answer)]);
    await expect(run()).resolves.toEqual({
      content: "text",
      finishReason: "stop",
      usage: { promptTokens: 19, completionTokens: 10 },
    });
    expect(callProvider).toHaveBeenCalledWith(provider, expect.objectContaining({ key: KEY }));
  });

  it.each(ALL_PROVIDERS)("tells the recorded failures of %s apart", async (provider) => {
    const { contextTooLarge, unknownModel } = shapes[provider];
    await expect(setUp(provider, [answered(contextTooLarge)]).run()).resolves.toEqual({
      error: { code: "context_too_large", status: 400, detail: "provider's context exceeded" },
    });
    await expect(setUp(provider, [answered(unknownModel)]).run()).resolves.toEqual({
      error: { code: "provider_error", status: 404, detail: "provider does not know the model" },
    });
  });

  it.each([
    [400, "provider_error", "provider refused the request"],
    [401, "provider_error", "provider refused the key"],
    [402, "provider_error", "provider takes no more requests"],
    [403, "provider_error", "provider refused the key"],
    [429, "provider_error", "provider takes no more requests"],
    [500, "engine_unavailable", "provider not answering"],
    [529, "engine_unavailable", "provider not answering"],
  ])("maps status %i the same at every provider", async (status, code, detail) => {
    for (const provider of ALL_PROVIDERS) {
      const body = { error: { message: `no good: ${KEY}` } };
      await expect(setUp(provider, [answered({ status, body })]).run()).resolves.toEqual({
        error: { code, status, detail },
      });
    }
  });

  it("reads a failure that OpenRouter sends with status 200", async () => {
    const { run } = setUp("openrouter", [answered(shapes.openrouter.failedAfterTheStart)]);
    await expect(run()).resolves.toEqual({
      error: { code: "provider_error", status: 429, detail: "provider takes no more requests" },
    });
  });

  it("names a used-up balance at Anthropic also when it comes as a 400 (F-264s1-1)", async () => {
    const body = { type: "error", error: { message: "Your credit balance is too low" } };
    await expect(setUp("anthropic", [answered({ status: 400, body })]).run()).resolves.toEqual({
      error: { code: "provider_error", status: 402, detail: "provider takes no more requests" },
    });
  });

  it("calls an answer without text what it is", async () => {
    const empty = {
      error: { code: "provider_error", status: 502, detail: "provider gave no answer text" },
    };
    const choices = [{ message: { content: null, refusal: "no" }, finish_reason: "stop" }];
    const refused = { content: [], stop_reason: "refusal" };
    await expect(
      setUp("openai", [answered({ status: 200, body: { choices } })]).run(),
    ).resolves.toEqual(empty);
    await expect(
      setUp("anthropic", [answered({ status: 200, body: refused })]).run(),
    ).resolves.toEqual(empty);
  });

  it("sends chat completions without temperature, the default model not thinking", async () => {
    const openai = setUp("openai", []);
    await openai.run();
    expect(openai.sent()).toEqual({
      model: "gpt-6-luna",
      messages: PAYLOAD.messages,
      response_format: PAYLOAD.response_format,
      max_completion_tokens: 900,
      stream: false,
      reasoning_effort: "none",
      store: false,
    });
    const openrouter = setUp("openrouter", [], { ownModel: "mistralai/some-model" });
    await openrouter.run();
    expect(openrouter.sent()).toEqual({
      model: "mistralai/some-model",
      messages: PAYLOAD.messages,
      response_format: PAYLOAD.response_format,
      max_tokens: 900 + THINKING_ROOM,
      stream: false,
    });
  });

  it("sends Anthropic its own format, with the schema as it takes it", async () => {
    const { run, sent } = setUp("anthropic", []);
    await run();
    expect(sent()).toEqual({
      model: "claude-haiku-5-5",
      max_tokens: 900,
      system: "Du hilfst einer Autorin.",
      messages: [{ role: "user", content: "Wer ist Ada?" }],
      output_config: { format: { type: "json_schema", schema: anthropicSchema(SCHEMA) } },
      thinking: { type: "disabled" },
    });
    expect(anthropicSchema(SCHEMA)).toEqual({
      type: "object",
      required: ["steps"],
      additionalProperties: false,
      properties: {
        steps: {
          type: "array",
          minItems: 1,
          description: "(minItems: 2, maxItems: 8)",
          items: { type: "string", description: '(pattern: "^new:")' },
        },
        note: { type: "string" },
      },
    });
  });

  it("puts a schema Anthropic refuses into the instructions, and does not try it again", async () => {
    const good = answered(shapes.anthropic.answer);
    const { run, sent, callProvider } = setUp("anthropic", [
      answered(shapes.anthropic.schemaRefused),
      good,
      good,
    ]);
    await expect(run()).resolves.toMatchObject({ content: "text" });
    expect(sent(1).output_config).toBeUndefined();
    expect(sent(1).system).toContain(JSON.stringify(SCHEMA));
    await run();
    expect(callProvider).toHaveBeenCalledTimes(3);
    expect(sent(2)).toEqual(sent(1));
  });

  it("stays with the provider the job was started with", async () => {
    const { run, callProvider } = setUp("openai", []);
    await run({ answerBySeconds: 60, provider: "anthropic" });
    expect(callProvider).toHaveBeenCalledWith("anthropic", expect.anything());
  });

  it("calls nobody without a key", async () => {
    const { run, callProvider } = setUp("openai", [], { key: null });
    await expect(run()).resolves.toEqual({
      error: { code: "provider_error", detail: "no key for the provider" },
    });
    expect(callProvider).not.toHaveBeenCalled();
  });

  it("reports a lost connection, and rejects on abort", async () => {
    const { run, callProvider } = setUp("openai", [{ kind: "network" }]);
    await expect(run()).resolves.toEqual({
      error: { code: "engine_unavailable", detail: "provider not answering" },
    });
    callProvider.mockRejectedValueOnce(new DOMException("Aborted", "AbortError"));
    await expect(run()).rejects.toThrow("Aborted");
  });
});

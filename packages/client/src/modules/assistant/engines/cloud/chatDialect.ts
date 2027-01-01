import { isRecord } from "../../../../shared/isRecord";
import {
  type CloudDialect,
  emptyAnswer,
  errorOf,
  failureOf,
  outputLimit,
  textAnswer,
  tooLarge,
} from "./dialect";

/** Where the chat completions of OpenAI and OpenRouter differ. */
type ChatRules = {
  limitField: "max_completion_tokens" | "max_tokens";
  /** Switches the default model's thinking off; the server asks for short, strict answers. */
  noThinking: Record<string, unknown>;
  extra?: Record<string, unknown>;
  /** The provider's own code of an error. */
  codeOf(error: Record<string, unknown>): unknown;
};

/**
 * The server's request is a chat completion already (T-264). Its temperature is left out: models
 * that think refuse one. Its format is the JSON mode, with the schema in the instructions: the
 * strict schemas of these providers allow no optional field, and Quiltor's have some.
 */
function chatDialect(rules: ChatRules): CloudDialect {
  const failure: CloudDialect["failure"] = (status, body) => {
    const code = rules.codeOf(errorOf(body));
    if (status === 413 || code === "context_length_exceeded") return tooLarge(status);
    return failureOf(code === "model_not_found" ? 404 : status);
  };
  return {
    failure,
    request: (payload, model, ownModel) => ({
      model,
      messages: payload.messages,
      ...(payload.response_format ? { response_format: payload.response_format } : {}),
      [rules.limitField]: outputLimit(payload, ownModel),
      stream: false,
      ...(ownModel ? {} : rules.noThinking),
      ...rules.extra,
    }),
    answer(body) {
      if (!isRecord(body)) return emptyAnswer();
      const choice = Array.isArray(body.choices) ? body.choices[0] : undefined;
      // OpenRouter answers 200 when the model's own provider fails after it has started.
      const failed = isRecord(body.error) ? body : isRecord(choice?.error) ? choice : null;
      if (failed) {
        const { code } = errorOf(failed);
        return failure(typeof code === "number" && code >= 400 ? code : 502, failed);
      }
      const content = choice?.message?.content;
      if (typeof content !== "string" || choice.finish_reason === "content_filter") {
        return emptyAnswer();
      }
      const usage = isRecord(body.usage) ? body.usage : {};
      return textAnswer(
        content,
        choice.finish_reason === "length",
        usage.prompt_tokens,
        usage.completion_tokens,
      );
    },
  };
}

// https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create
// https://developers.openai.com/api/docs/guides/error-codes
export const OPENAI_DIALECT = chatDialect({
  limitField: "max_completion_tokens",
  noThinking: { reasoning_effort: "none" },
  // OpenAI is not to keep the author's texts for its dashboard.
  extra: { store: false },
  codeOf: (error) => error.code,
});

// https://openrouter.ai/docs/api-reference/overview, https://openrouter.ai/docs/api-reference/errors
export const OPENROUTER_DIALECT = chatDialect({
  limitField: "max_tokens",
  noThinking: { reasoning: { effort: "none" } },
  codeOf: (error) => (isRecord(error.metadata) ? error.metadata.error_type : undefined),
});

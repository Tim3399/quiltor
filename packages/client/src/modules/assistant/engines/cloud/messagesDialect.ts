import { isRecord } from "../../../../shared/isRecord";
import {
  type CloudDialect,
  emptyAnswer,
  errorOf,
  failureOf,
  type ModelRequest,
  outputLimit,
  textAnswer,
  tooLarge,
} from "./dialect";

type Message = { role: string; content: string };

function messagesOf(payload: ModelRequest): Message[] {
  return Array.isArray(payload.messages) ? (payload.messages as Message[]) : [];
}

/** The JSON schema the server asks the answer to follow, or null. */
function schemaOf(payload: ModelRequest): Record<string, unknown> | null {
  const format = payload.response_format;
  if (!isRecord(format) || !isRecord(format.json_schema)) return null;
  return isRecord(format.json_schema.schema) ? format.json_schema.schema : null;
}

const KEPT = new Set(["type", "enum", "const", "required", "description"]);

/**
 * The schema as Anthropic takes it: every object closed, at most `minItems: 1`. The limits it
 * refuses (`maxItems`, `minimum`, `pattern`, ...) go into the description, where the model reads
 * them; the server checks the answer against the whole schema either way.
 * https://platform.claude.com/docs/en/build-with-claude/structured-outputs/schema-rules
 */
export function anthropicSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const told: string[] = [];
  for (const [keyword, value] of Object.entries(schema)) {
    if (KEPT.has(keyword)) result[keyword] = value;
    else if (keyword === "properties" && isRecord(value)) {
      result.properties = Object.fromEntries(
        Object.entries(value).map(([name, item]) => [
          name,
          isRecord(item) ? anthropicSchema(item) : item,
        ]),
      );
    } else if (keyword === "items" && isRecord(value)) result.items = anthropicSchema(value);
    else if (keyword === "anyOf" && Array.isArray(value)) {
      result.anyOf = value.map((item) => (isRecord(item) ? anthropicSchema(item) : item));
    } else if (keyword === "minItems" && Number(value) <= 1) result.minItems = value;
    else if (keyword !== "additionalProperties") told.push(`${keyword}: ${JSON.stringify(value)}`);
  }
  if (Number(schema.minItems) > 1) result.minItems = 1;
  if (result.type === "object" || result.properties) result.additionalProperties = false;
  if (told.length) {
    result.description = [result.description, `(${told.join(", ")})`].filter(Boolean).join(" ");
  }
  return result;
}

/**
 * Anthropic's own Messages API (T-264): its OpenAI-compatible address takes no JSON mode. The
 * instructions are a field of their own, and there is no temperature, which it refuses.
 * https://platform.claude.com/docs/en/build-with-claude/working-with-messages
 */
export const ANTHROPIC_DIALECT: CloudDialect = {
  request(payload, model, ownModel) {
    const messages = messagesOf(payload);
    const schema = schemaOf(payload);
    const system = messages.filter(({ role }) => role === "system").map(({ content }) => content);
    return {
      model,
      max_tokens: outputLimit(payload, ownModel),
      ...(system.length ? { system: system.join("\n\n") } : {}),
      messages: messages.filter(({ role }) => role !== "system"),
      ...(schema
        ? { output_config: { format: { type: "json_schema", schema: anthropicSchema(schema) } } }
        : {}),
      // Only the default model is known to take it; others answer 400.
      // https://platform.claude.com/docs/en/build-with-claude/thinking/turn-off
      ...(ownModel ? {} : { thinking: { type: "disabled" } }),
    };
  },
  // https://platform.claude.com/docs/en/build-with-claude/handling-stop-reasons
  answer(body) {
    if (!isRecord(body) || !Array.isArray(body.content) || body.stop_reason === "refusal") {
      return emptyAnswer();
    }
    const text = body.content
      .filter((block) => isRecord(block) && block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("");
    const usage = isRecord(body.usage) ? body.usage : {};
    const cutOff =
      body.stop_reason === "max_tokens" || body.stop_reason === "model_context_window_exceeded";
    return textAnswer(text, cutOff, usage.input_tokens, usage.output_tokens);
  },
  // https://platform.claude.com/docs/en/api/errors
  failure(status, body) {
    const { message } = errorOf(body);
    const says = (words: RegExp) => typeof message === "string" && words.test(message);
    const long = says(/prompt is too long/i);
    // A used-up balance is a 402 there; it has come as a 400 as well (F-264s1-1).
    if (status === 400 && says(/credit balance/i)) return failureOf(402);
    return status === 413 || (status === 400 && long) ? tooLarge(status) : failureOf(status);
  },
  // A schema it finds too complex to compile, or a rule of it that it does not know.
  refusedSchema(status, body) {
    const { message } = errorOf(body);
    return status === 400 && typeof message === "string" && /schema|output_config/i.test(message);
  },
  schemaInText(payload) {
    const schema = schemaOf(payload);
    if (!schema) return payload;
    const { response_format: _format, ...rest } = payload;
    const instruction = `Reply with one JSON object only, no prose around it. It must validate against this JSON schema:\n${JSON.stringify(schema)}`;
    return {
      ...rest,
      messages: [{ role: "system", content: instruction }, ...messagesOf(payload)],
    };
  },
};

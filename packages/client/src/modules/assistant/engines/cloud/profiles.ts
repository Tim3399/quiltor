import type { ProviderProfileId } from "../../../../platform";
import { OPENAI_DIALECT, OPENROUTER_DIALECT } from "./chatDialect";
import type { CloudDialect } from "./dialect";
import { ANTHROPIC_DIALECT } from "./messagesDialect";

/**
 * A provider an author's own key can be for (T-264). Fixed entries: where each one lives and how
 * it takes the key only the transport knows (platform/http/providerCall).
 */
export type CloudProfile = {
  /** The company's name, the same in every language. */
  name: string;
  /** Cheap and quick, read from the provider's model list on 2027-01-01. */
  defaultModel: string;
  /** Whether the server sends the JSON schema as the answer's format, not in the instructions. */
  grammar: boolean;
  dialect: CloudDialect;
};

export const CLOUD_PROFILES: Readonly<Record<ProviderProfileId, CloudProfile>> = {
  openai: {
    name: "OpenAI",
    defaultModel: "gpt-6-luna",
    grammar: false,
    dialect: OPENAI_DIALECT,
  },
  openrouter: {
    name: "OpenRouter",
    defaultModel: "openai/gpt-6-luna",
    grammar: false,
    dialect: OPENROUTER_DIALECT,
  },
  anthropic: {
    name: "Anthropic",
    defaultModel: "claude-haiku-5-5",
    grammar: true,
    dialect: ANTHROPIC_DIALECT,
  },
};

export const ALL_PROVIDERS = Object.keys(CLOUD_PROFILES) as ProviderProfileId[];

/**
 * The providers an author can pick. One joins once the owner has tried it with a real key
 * (quiltor-kb/dev/T-264.md); with QUILTOR_TEST_HOOKS=1 all of them are offered.
 */
export const offeredProviders: readonly ProviderProfileId[] = [];

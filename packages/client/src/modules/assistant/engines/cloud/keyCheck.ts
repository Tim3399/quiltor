import type { ProviderProfileId } from "../../../../platform";

/** What is wrong with a key as it was typed, or null (T-264). */
export type KeyProblem =
  | { kind: "invalid" | "subscription" }
  /** It is another provider's: sent to this one, it would be given away. */
  | { kind: "other"; provider: ProviderProfileId };

/**
 * The sign-in of a subscription and not an API key: Claude's OAuth tokens, the session and the
 * access token of a ChatGPT login. The providers' terms keep those to their own programs.
 */
const SIGN_IN = /^(?:sk-ant-(?:oat|ort|sid)|sess-|eyJ)/;

function ownerOf(key: string): ProviderProfileId | null {
  if (key.startsWith("sk-ant-")) return "anthropic";
  if (key.startsWith("sk-or-")) return "openrouter";
  return key.startsWith("sk-") ? "openai" : null;
}

export function keyProblem(key: string, provider: ProviderProfileId): KeyProblem | null {
  if (SIGN_IN.test(key)) return { kind: "subscription" };
  // Anything a request header cannot carry is no key either.
  if (!/^[\x21-\x7e]{16,1000}$/.test(key)) return { kind: "invalid" };
  const owner = ownerOf(key);
  return owner && owner !== provider ? { kind: "other", provider: owner } : null;
}

/** A model id goes to Quiltor's server with the job, so a key typed there by mistake is none. */
export function validModel(model: string): boolean {
  return /^[\w.:/@~+-]{1,128}$/.test(model) && !SIGN_IN.test(model) && !ownerOf(model);
}

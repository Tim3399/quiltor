import type { AssistantProviderGateway, ProviderProfileId } from "../application";

/**
 * Where each provider profile lives and how it takes the key (T-264). The only place that holds a
 * provider URL: the executor names a profile, never an address, so no free URL reaches fetch. The
 * origins are the providerHosts of src/quiltor/bootstrap/csp-policy.json.
 */
const PROVIDERS: Readonly<
  Record<ProviderProfileId, { url: string; headers(key: string): Record<string, string> }>
> = {
  openai: {
    url: "https://api.openai.com/v1/chat/completions",
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
  },
  openrouter: {
    url: "https://openrouter.ai/api/v1/chat/completions",
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
  },
  anthropic: {
    url: "https://api.anthropic.com/v1/messages",
    headers: (key) => ({
      "x-api-key": key,
      "anthropic-version": "2026-10-21",
      // Anthropic answers a browser only when the page says that it means it.
      "anthropic-dangerous-direct-browser-access": "true",
    }),
  },
};

function provider(profile: ProviderProfileId) {
  // Own properties only: "constructor" or "__proto__" must not resolve to anything.
  if (!Object.hasOwn(PROVIDERS, profile)) {
    throw new Error(`Unknown provider profile: ${String(profile)}`);
  }
  return PROVIDERS[profile];
}

export function providerUrl(profile: ProviderProfileId): string {
  return provider(profile).url;
}

export function createProviderCallGateway(): AssistantProviderGateway {
  return {
    async callProvider(profile, { key, body, signal }) {
      const { url, headers } = provider(profile);
      let response: Response;
      try {
        response = await fetch(url, {
          method: "POST",
          cache: "no-store",
          credentials: "omit",
          // The address of the page names the world, which is nobody's business there.
          referrerPolicy: "no-referrer",
          // The key goes to this address and to no other one the answer might name.
          redirect: "error",
          headers: { "Content-Type": "application/json", ...headers(key) },
          body,
          signal,
        });
      } catch (error) {
        if (signal.aborted) throw error;
        // fetch rejects with a TypeError for a refused connection and for CORS alike.
        return { kind: "network" };
      }
      let parsed: unknown = null;
      try {
        parsed = await response.json();
      } catch (error) {
        if (signal.aborted) throw error;
        // Cut off while it was read: no answer, whatever its status was.
        if (!(error instanceof SyntaxError)) return { kind: "network" };
      }
      return { kind: "answer", status: response.status, body: parsed };
    },
  };
}

import type { AssistantProviderGateway, ProviderProfileId } from "../../../../platform";
import type { ClientEngineExecutor } from "../types";
import { PROVIDER_KEY_MISSING, PROVIDER_NOT_ANSWERING } from "./cloudErrors";
import type { CloudStore } from "./cloudStore";
import { CLOUD_PROFILES } from "./profiles";

/**
 * Answers the server's model calls through the author's own key (T-264): the request in the
 * provider's dialect, straight from this browser to the provider.
 * An abort through `signal` rejects: the relay loop sees the abort and answers `cancelled`
 * itself, so nothing is reported to the provider.
 */
export function createCloudExecutor(
  store: Pick<CloudStore, "access" | "getState">,
  transport: AssistantProviderGateway,
): ClientEngineExecutor {
  // Asked again and again, a schema that was refused once would cost a second call every time.
  const refusedSchemas = new Set<string>();
  return {
    async execute(payload, signal, limits) {
      // The provider the job was started with: the author may have picked another one since.
      const started = limits?.provider;
      const provider =
        started && Object.hasOwn(CLOUD_PROFILES, started)
          ? (started as ProviderProfileId)
          : store.getState().provider;
      const { dialect } = CLOUD_PROFILES[provider];
      const { key, model, ownModel } = store.access(provider);
      if (!key) return { error: { code: "provider_error", detail: PROVIDER_KEY_MISSING } };
      const call = (request: Record<string, unknown>) =>
        transport.callProvider(provider, {
          key,
          body: JSON.stringify(dialect.request(request, model, ownModel)),
          signal,
        });
      const { refusedSchema, schemaInText } = dialect;
      const schema = `${model} ${JSON.stringify(payload.response_format)}`;
      const inText = schemaInText && refusedSchemas.has(schema);
      let answer = await call(inText ? schemaInText(payload) : payload);
      if (
        !inText &&
        schemaInText &&
        payload.response_format &&
        answer.kind === "answer" &&
        refusedSchema?.(answer.status, answer.body)
      ) {
        refusedSchemas.add(schema);
        answer = await call(schemaInText(payload));
      }
      if (answer.kind === "network") {
        return { error: { code: "engine_unavailable", detail: PROVIDER_NOT_ANSWERING } };
      }
      const { status, body } = answer;
      return status >= 200 && status < 300 ? dialect.answer(body) : dialect.failure(status, body);
    },
  };
}

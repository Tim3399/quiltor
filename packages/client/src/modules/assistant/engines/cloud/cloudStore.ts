import type { PlatformGateway, ProviderProfileId } from "../../../../platform";
import { CLOUD_PROFILES } from "./profiles";

// Not secret, so they are preferences: which provider, and the model she named for one.
const PROVIDER_PREFERENCE = "quiltor-assistant-provider";
const MODEL_PREFERENCE = "quiltor-assistant-model-";
const KEY_SECRET = "assistant-key-";

/** What the panel shows. The key itself is not in it: only its end ever reaches the page. */
export type CloudState = {
  provider: ProviderProfileId;
  key: { end: string; remembered: boolean } | null;
  /** The model she named, or empty for the profile's default. */
  ownModel: string;
};

export type CloudAccess = { key: string | null; model: string; ownModel: boolean };

type Host = Pick<PlatformGateway, "preferences" | "secrets">;

/** The author's providers, keys and models in this browser (T-264). `host` is asked per call. */
export function createCloudStore(offered: readonly ProviderProfileId[], host: () => Host) {
  const listeners = new Set<() => void>();
  let state: CloudState | null = null;
  let stopListening = () => {};

  const read = (): CloudState => {
    const { preferences, secrets } = host();
    const stored = preferences.get(PROVIDER_PREFERENCE);
    const provider = offered.find((id) => id === stored) ?? offered[0];
    const key = secrets.get(KEY_SECRET + provider);
    return {
      provider,
      key: key
        ? { end: key.slice(-4), remembered: secrets.remembered(KEY_SECRET + provider) }
        : null,
      ownModel: preferences.get(MODEL_PREFERENCE + provider) ?? "",
    };
  };
  const refresh = () => {
    state = read();
    for (const listener of listeners) listener();
  };
  const getState = () => {
    state ??= read();
    return state;
  };

  return {
    offered,
    getState,
    subscribe(listener: () => void) {
      // Nobody told this store of a change while nobody listened: it reads afresh.
      if (!listeners.size) {
        state = null;
        stopListening = host().secrets.subscribe(refresh);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) stopListening();
      };
    },
    chooseProvider(provider: ProviderProfileId) {
      host().preferences.set(PROVIDER_PREFERENCE, provider);
      refresh();
    },
    saveKey(key: string, remember: boolean) {
      host().secrets.set(KEY_SECRET + getState().provider, key, { remember });
      refresh();
    },
    forgetKey() {
      host().secrets.remove(KEY_SECRET + getState().provider);
      refresh();
    },
    /** Empty goes back to the profile's default. */
    chooseModel(model: string) {
      const name = MODEL_PREFERENCE + getState().provider;
      if (model) host().preferences.set(name, model);
      else host().preferences.remove(name);
      refresh();
    },
    /** What a call to `provider` needs, as it is stored right now. */
    access(provider: ProviderProfileId): CloudAccess {
      const { preferences, secrets } = host();
      const own = preferences.get(MODEL_PREFERENCE + provider);
      const { defaultModel } = CLOUD_PROFILES[provider];
      return {
        key: secrets.get(KEY_SECRET + provider),
        model: own || defaultModel,
        ownModel: Boolean(own) && own !== defaultModel,
      };
    },
  };
}

export type CloudStore = ReturnType<typeof createCloudStore>;

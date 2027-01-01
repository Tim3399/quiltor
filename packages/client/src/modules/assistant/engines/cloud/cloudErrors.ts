// Why a provider's call gave no answer, as the `detail` a job's error carries (T-264). Fixed
// words of ours and never the provider's own: its message may quote the request or the key.
// engineErrors.ts puts each one in the author's words.

export const PROVIDER_NOT_ANSWERING = "provider not answering";
export const PROVIDER_BUSY = "provider takes no more requests";
export const PROVIDER_KEY_REFUSED = "provider refused the key";
export const PROVIDER_BAD_REQUEST = "provider refused the request";
export const PROVIDER_UNKNOWN_MODEL = "provider does not know the model";
export const PROVIDER_EMPTY_ANSWER = "provider gave no answer text";
export const PROVIDER_CONTEXT = "provider's context exceeded";
export const PROVIDER_KEY_MISSING = "no key for the provider";

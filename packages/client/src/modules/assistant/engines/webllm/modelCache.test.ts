import { deleteModelAllInfoInCache, hasModelInCache, prebuiltAppConfig } from "@mlc-ai/web-llm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebllmRuntime, MODEL_ID } from "./webllmRuntime";
import type { WebllmPackage } from "./webllmTypes";

/** The browser's Cache API, as far as the package and the removal use it. */
function fakeCaches() {
  const stores = new Map<string, Map<string, string>>();
  const address = (request: RequestInfo | URL) =>
    request instanceof Request ? request.url : String(request);
  const store = (name: string) => {
    let entries = stores.get(name);
    if (!entries) {
      entries = new Map();
      stores.set(name, entries);
    }
    return entries;
  };
  const cache = (entries: Map<string, string>) => ({
    match: async (request: RequestInfo | URL) => {
      const body = entries.get(address(request));
      return body === undefined ? undefined : new Response(body);
    },
    keys: async () => [...entries.keys()].map((url) => new Request(url)),
    delete: async (request: RequestInfo | URL) => entries.delete(address(request)),
    add: async () => {
      throw new Error("no network in a test");
    },
  });
  return {
    store,
    left: () => [...stores.values()].flatMap((entries) => [...entries.keys()]).sort(),
    open: async (name: string) => cache(store(name)),
  };
}

afterEach(() => vi.unstubAllGlobals());

// T-280: the package removes the weight shards and leaves their index, tensor-cache.json.
describe("removing the browser model", () => {
  it("leaves no entry of this model in the cache, and every other model's", async () => {
    const record = prebuiltAppConfig.model_list.find((model) => model.model_id === MODEL_ID);
    if (!record) throw new Error(`${MODEL_ID} is not in the package's catalog`);
    const base = `${record.model}/resolve/main/`;
    const other = "https://huggingface.co/mlc-ai/Other-Model-MLC/resolve/main/";
    const caches = fakeCaches();
    for (const root of [base, other]) {
      caches
        .store("webllm/model")
        .set(
          `${root}tensor-cache.json`,
          JSON.stringify({ records: [{ dataPath: "params_shard_0.bin" }] }),
        );
      for (const file of ["params_shard_0.bin", "tokenizer.json"])
        caches.store("webllm/model").set(`${root}${file}`, "x");
      caches.store("webllm/config").set(`${root}mlc-chat-config.json`, "{}");
    }
    vi.stubGlobal("caches", caches);

    const runtime = createWebllmRuntime(
      { deleteModelAllInfoInCache, hasModelInCache, prebuiltAppConfig } as unknown as WebllmPackage,
      () => {
        throw new Error("no worker is needed to remove");
      },
    );
    await runtime.remove();

    expect(caches.left()).toEqual(
      [
        `${other}mlc-chat-config.json`,
        `${other}params_shard_0.bin`,
        `${other}tensor-cache.json`,
        `${other}tokenizer.json`,
      ].sort(),
    );
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { response } from "../../test/response";
import { createPlaceMapsHttpGateway } from "./placeMaps";
import { createHttpApplicationState } from "./request";
import { createWorldsHttpGateway } from "./worlds";

const WORLD_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const world = {
  id: WORLD_ID,
  title: 'Welt mit "Zitat"',
  backupUrl: "https://backup.example.test/welt.git?x=1&y=2",
  updated: "2026-08-21T10:00:00Z",
};
type Gateway = ReturnType<typeof createWorldsHttpGateway>;
const posts = [
  {
    name: "open",
    call: (gateway: Gateway) => gateway.open(WORLD_ID),
    body: `{"id":"${WORLD_ID}"}`,
    decoded: true,
  },
  {
    name: "create",
    call: (gateway: Gateway) => gateway.create(world.title, world.backupUrl),
    body: '{"title":"Welt mit \\"Zitat\\"","backupUrl":"https://backup.example.test/welt.git?x=1&y=2"}',
    decoded: true,
  },
  {
    name: "delete",
    call: (gateway: Gateway) => gateway.delete(WORLD_ID),
    body: `{"id":"${WORLD_ID}"}`,
    decoded: false,
  },
  {
    name: "restore",
    call: (gateway: Gateway) => gateway.restore(WORLD_ID),
    body: `{"id":"${WORLD_ID}"}`,
    decoded: false,
  },
  {
    name: "purge",
    call: (gateway: Gateway) => gateway.purge(WORLD_ID),
    body: `{"id":"${WORLD_ID}"}`,
    decoded: false,
  },
];

afterEach(() => vi.unstubAllGlobals());

describe("worlds HTTP port", () => {
  it("sends the request key of a create in the body, and none without one", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => response({ ok: true, world }));
    vi.stubGlobal("fetch", fetchMock);
    const gateway = createWorldsHttpGateway(createHttpApplicationState());

    await gateway.create("Welt", "", "0123abcd-4567-89ab-cdef-0123456789ab");
    await gateway.create("Welt", "");

    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      title: "Welt",
      backupUrl: "",
      requestKey: "0123abcd-4567-89ab-cdef-0123456789ab",
    });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ title: "Welt", backupUrl: "" });
  });

  it("makes keys the server accepts, a new one each time", () => {
    const gateway = createWorldsHttpGateway(createHttpApplicationState());
    const keys = [gateway.createRequestKey(), gateway.createRequestKey()];
    for (const key of keys) expect(key).toMatch(/^[A-Za-z0-9-]{8,64}$/);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("reads the mark of a removal that stopped halfway in the trash, and refuses a wrong one", async () => {
    const trashed = { ...world, deletedAt: "2026-08-24T12:00:00Z" };
    const gateway = (worlds: unknown[]) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ ok: true, worlds })));
      return createWorldsHttpGateway(createHttpApplicationState());
    };
    const marked = await gateway([{ ...trashed, purgeStarted: true }, trashed]).listTrash();
    expect(marked.worlds.map((entry) => entry.purgeStarted)).toEqual([true, undefined]);
    await expect(gateway([{ ...trashed, purgeStarted: false }]).listTrash()).rejects.toThrow(
      "Invalid world wire value",
    );
  });

  it("names the trash entry a permanent removal is meant for (D-410)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(response({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const gateway = createWorldsHttpGateway(createHttpApplicationState());
    await gateway.purge(WORLD_ID, "2026-12-01T10:11:12.123456+01:00");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      id: WORLD_ID,
      deletedAt: "2026-12-01T10:11:12.123456+01:00",
    });
  });

  it("hands on the answer that says a removal had begun", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response({ ok: true, purgeInterrupted: true })),
    );
    const gateway = createWorldsHttpGateway(createHttpApplicationState());
    await expect(gateway.restore(WORLD_ID)).resolves.toEqual({ ok: true, purgeInterrupted: true });
  });
  it.each(posts)("preserves $name serialization failure timing before fetch", async (post) => {
    const failure = new Error("Serialization failed");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const stringify = vi.spyOn(JSON, "stringify").mockImplementationOnce(() => {
      throw failure;
    });
    try {
      const gateway = createWorldsHttpGateway(createHttpApplicationState());
      if (post.decoded) await expect(post.call(gateway)).rejects.toBe(failure);
      else expect(() => post.call(gateway)).toThrow(failure);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
    }
  });

  it.each(posts)("preserves exact $name POST arguments with or without selection", async (post) => {
    for (const selection of ["", "selected /?&"]) {
      const fetchMock = vi.fn().mockResolvedValue(response({ ok: true, world }));
      vi.stubGlobal("fetch", fetchMock);
      const state = createHttpApplicationState();
      const gateway = createWorldsHttpGateway(state);
      gateway.select(selection);
      await expect(post.call(gateway)).resolves.toEqual({ ok: true, world });
      expect(fetchMock.mock.calls).toStrictEqual([
        [
          `/api/worlds/${post.name}`,
          {
            cache: "no-store",
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: post.body,
          },
        ],
      ]);
      expect(state.activeWorldId).toBe(selection);
    }
  });

  it.each(posts)(
    "keeps $name request arguments fixed across a pending selection change",
    async (post) => {
      let resolve!: (value: Response) => void;
      const fetchMock = vi.fn(
        () =>
          new Promise<Response>((done) => {
            resolve = done;
          }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const state = createHttpApplicationState();
      const gateway = createWorldsHttpGateway(state);
      gateway.select(WORLD_ID);
      const request = post.call(gateway);
      expect(fetchMock).toHaveBeenCalledOnce();
      gateway.select("another-world");
      resolve(response({ ok: true, world }));
      await expect(request).resolves.toEqual({ ok: true, world });
      expect(fetchMock.mock.calls[0]).toStrictEqual([
        `/api/worlds/${post.name}`,
        {
          cache: "no-store",
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: post.body,
        },
      ]);
      expect(state.activeWorldId).toBe("another-world");
    },
  );

  it.each(posts)("propagates $name transport and structured HTTP errors", async (post) => {
    const gateway = createWorldsHttpGateway(createHttpApplicationState());
    const abort = new DOMException("Cancelled", "AbortError");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(abort));
    await expect(post.call(gateway)).rejects.toBe(abort);
    const lost = new TypeError("Network failed");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(lost));
    await expect(post.call(gateway)).rejects.toMatchObject({
      name: "NetworkFailure",
      message:
        "Quiltor ist gerade nicht erreichbar. Prüfe deine Verbindung und versuche es erneut.",
      cause: lost,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: { code: "storage.locked", params: { world: WORLD_ID }, retryable: true },
          }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    await expect(post.call(gateway)).rejects.toMatchObject({
      code: "storage.locked",
      category: "conflict",
      params: { world: WORLD_ID },
      retryable: true,
    });
  });

  it.each(posts)("preserves $name malformed-success and decoder behavior", async (post) => {
    const gateway = createWorldsHttpGateway(createHttpApplicationState());
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response({ ok: true, world: { id: WORLD_ID } })),
    );
    if (post.decoded) {
      await expect(post.call(gateway)).rejects.toThrow("Invalid world wire value");
    } else {
      await expect(post.call(gateway)).resolves.toEqual({ ok: true, world: { id: WORLD_ID } });
    }
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("invalid json", { status: 200 })),
    );
    if (post.decoded) await expect(post.call(gateway)).rejects.toBeInstanceOf(TypeError);
    else await expect(post.call(gateway)).resolves.toBeNull();
  });

  it("maps world wires and keeps every command on its dedicated route", async () => {
    const firstWorld = {
      id: WORLD_ID,
      title: "Erste Welt",
      backupUrl: "https://backup.example.test/first.git",
      updated: "2026-08-21T10:00:00Z",
    };
    const secondWorld = {
      ...firstWorld,
      id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      title: "Zweite Welt",
    };
    const trashedWorld = {
      ...firstWorld,
      deletedAt: "2026-08-22T10:00:00Z",
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response({ ok: true, worlds: [firstWorld] }))
      .mockResolvedValueOnce(response({ ok: true, worlds: [trashedWorld] }))
      .mockResolvedValueOnce(response({ ok: true, world: firstWorld }))
      .mockResolvedValueOnce(response({ ok: true, world: secondWorld }))
      .mockResolvedValueOnce(response({ ok: true }))
      .mockResolvedValueOnce(response({ ok: true }))
      .mockResolvedValueOnce(response({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const state = createHttpApplicationState();
    const worlds = createWorldsHttpGateway(state);

    await expect(worlds.list()).resolves.toEqual({ ok: true, worlds: [firstWorld] });
    await expect(worlds.listTrash()).resolves.toEqual({ ok: true, worlds: [trashedWorld] });
    await expect(worlds.open(WORLD_ID)).resolves.toEqual({ ok: true, world: firstWorld });
    await expect(worlds.create("Zweite Welt", secondWorld.backupUrl)).resolves.toEqual({
      ok: true,
      world: secondWorld,
    });
    await expect(worlds.delete(WORLD_ID)).resolves.toEqual({ ok: true });
    await expect(worlds.restore(WORLD_ID)).resolves.toEqual({ ok: true });
    await expect(worlds.purge(WORLD_ID)).resolves.toEqual({ ok: true });

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/worlds",
      "/api/worlds/trash",
      "/api/worlds/open",
      "/api/worlds/create",
      "/api/worlds/delete",
      "/api/worlds/restore",
      "/api/worlds/purge",
    ]);
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toEqual({ id: WORLD_ID });
    expect(JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body))).toEqual({
      title: "Zweite Welt",
      backupUrl: secondWorld.backupUrl,
    });
    for (const call of fetchMock.mock.calls.slice(4)) {
      expect(JSON.parse(String(call[1]?.body))).toEqual({ id: WORLD_ID });
    }
    for (const call of fetchMock.mock.calls.slice(2)) {
      expect(call[1]).toEqual(
        expect.objectContaining({
          method: "POST",
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
  });

  it("stores the selected world in the shared HTTP state without issuing a request", () => {
    const state = createHttpApplicationState();
    const worlds = createWorldsHttpGateway(state);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    worlds.select(WORLD_ID);

    expect(state.activeWorldId).toBe(WORLD_ID);
    expect(state.selectionGeneration).toBe(1);
    state.revisions.manuscript = 9;
    worlds.select(WORLD_ID);
    expect(state.selectionGeneration).toBe(2);
    expect(state.revisions).toEqual({ manuscript: 0, figures: 0, storyboards: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects trash entries without a valid deletion timestamp", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response({
          ok: true,
          worlds: [
            {
              id: WORLD_ID,
              title: "Broken",
              backupUrl: "",
              updated: "2026-08-21T10:00:00Z",
              deletedAt: "not-a-date",
            },
          ],
        }),
      ),
    );

    await expect(createWorldsHttpGateway(createHttpApplicationState()).listTrash()).rejects.toThrow(
      "Invalid world wire value",
    );
  });

  it("opens a fresh example-world preview in the given language and keeps its marks", async () => {
    const preview = { ...world, origin: "example", preview: true };
    const fetchMock = vi.fn().mockResolvedValue(response({ ok: true, world: preview }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await createWorldsHttpGateway(createHttpApplicationState()).openExample("en");

    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/worlds/open-example");
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe('{"lang":"en"}');
    expect(result.world).toMatchObject({ origin: "example", preview: true });
  });

  it("discards a preview with a JSON request that survives the page being left", () => {
    const fetchMock = vi.fn().mockResolvedValue(response({ ok: true, discarded: true }));
    vi.stubGlobal("fetch", fetchMock);

    createWorldsHttpGateway(createHttpApplicationState()).discardPreview(WORLD_ID);

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("/api/worlds/discard-preview");
    expect(init).toMatchObject({
      method: "POST",
      keepalive: true,
      headers: { "Content-Type": "application/json" },
      body: `{"id":"${WORLD_ID}"}`,
    });
  });

  it("does not discard a preview while a map image is being uploaded to it", async () => {
    let answer: (value: Response) => void = () => undefined;
    const fetchMock = vi.fn((url: string) =>
      url.startsWith("/api/place-maps")
        ? new Promise<Response>((resolve) => {
            answer = resolve;
          })
        : Promise.resolve(response({ ok: true, discarded: true })),
    );
    vi.stubGlobal("fetch", fetchMock);
    const state = createHttpApplicationState();
    const worlds = createWorldsHttpGateway(state);
    worlds.select(WORLD_ID);
    const discards = () =>
      fetchMock.mock.calls.filter(([url]) => url === "/api/worlds/discard-preview").length;

    const upload = createPlaceMapsHttpGateway(state).store(new Blob(["x"]));
    worlds.discardPreview(WORLD_ID);
    expect(discards()).toBe(0);

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    answer(response({ id: "a" }));
    await upload;
    worlds.discardPreview(WORLD_ID);
    expect(discards()).toBe(1);
  });

  it("refuses an origin or a preview mark it does not know", async () => {
    for (const marks of [{ origin: "imported" }, { preview: false }, { preview: "yes" }]) {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(response({ ok: true, worlds: [{ ...world, ...marks }] })),
      );
      await expect(createWorldsHttpGateway(createHttpApplicationState()).list()).rejects.toThrow(
        TypeError,
      );
    }
  });
});

describe("asking about one world (T-528)", () => {
  const lookUp = async (reply: () => Response | Promise<Response>) => {
    const fetch = vi.fn(async () => reply());
    vi.stubGlobal("fetch", fetch);
    const result = await createWorldsHttpGateway(createHttpApplicationState()).lookUp(WORLD_ID);
    return { result, url: String((fetch.mock.calls[0] as unknown[])[0]) };
  };
  const error = (code: string) => ({ ok: false, error: { code, message: "x", retryable: false } });

  it("keeps a world id with reserved characters inside its query value", async () => {
    const fetch = vi.fn(async () => response({ ok: true }));
    vi.stubGlobal("fetch", fetch);

    await createWorldsHttpGateway(createHttpApplicationState()).lookUp("a b&world=c#d");

    expect((fetch.mock.calls[0] as unknown[])[0]).toBe(
      "/api/revisions?world=a%20b%26world%3Dc%23d",
    );
  });

  it("reads through the server's lookup of that world, and nothing else", async () => {
    const { result, url } = await lookUp(() =>
      response({ ok: true, revisions: { manuscript: 1, figures: 1, storyboards: 1 } }),
    );
    expect(result).toBe("there");
    expect(url).toBe(`/api/revisions?world=${WORLD_ID}`);
  });

  it("calls a world gone only when the server says it does not have it", async () => {
    expect((await lookUp(() => response(error("request.not_found"), 404))).result).toBe("gone");
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["a missing route", () => response(error("route_not_found"), 404)],
    ["a proxy's 404 without a code", () => new Response("Not Found", { status: 404 })],
    ["another account's world", () => response(error("world.forbidden"), 403)],
    ["a world another program holds", () => response(error("storage.locked"), 503)],
    ["no answer", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("leaves it unclear after %s", async (_name, reply) => {
    expect((await lookUp(reply)).result).toBe("unclear");
  });
});

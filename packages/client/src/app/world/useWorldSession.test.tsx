import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApplicationGatewayError, quiltorClient } from "../../platform";
import { deferred } from "../../test/deferred";
import { useWorldSession } from "./useWorldSession";

const firstWorld = {
  id: "world-a",
  title: "Welt A",
  backupUrl: "",
  updated: "2026-08-23T12:00:00.000Z",
};
const refreshedWorld = {
  ...firstWorld,
  updated: "2026-08-23T12:30:00.000Z",
};
const secondWorld = {
  ...firstWorld,
  id: "world-b",
  title: "Welt B",
};

const manuscript = (title: string) => ({
  chapters: [{ id: `chapter-${title}`, title, body: "", note: "" }],
});
const figures = { nodes: [], edges: [] };
const storyboards = { boards: [], nodes: [], edges: [] };

describe("useWorldSession", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    history.replaceState(null, "", "/");
  });

  it("returns to the refreshed world selection without reloading the page", async () => {
    const select = vi.spyOn(quiltorClient.application.worlds, "select");
    vi.spyOn(quiltorClient.application.worlds, "list")
      .mockResolvedValueOnce({ ok: true, worlds: [firstWorld] })
      .mockResolvedValueOnce({ ok: true, worlds: [refreshedWorld] });
    vi.spyOn(quiltorClient.application.worlds, "open").mockResolvedValue({
      ok: true,
      world: firstWorld,
    });
    vi.spyOn(quiltorClient.application.manuscript, "load").mockResolvedValue({ chapters: [] });
    vi.spyOn(quiltorClient.application.storyWorld, "load").mockResolvedValue({
      nodes: [],
      edges: [],
    });
    vi.spyOn(quiltorClient.application.storyboards, "load").mockResolvedValue({
      boards: [{ id: "main-storyboard", title: "Main Storyboard" }],
      nodes: [],
      edges: [],
    });

    const onDocumentsLoaded = vi.fn();
    const { result } = renderHook(() => useWorldSession(onDocumentsLoaded));
    await waitFor(() => expect(result.current.worlds).toEqual([firstWorld]));
    await act(async () => result.current.open(firstWorld.id));
    expect(result.current.world).toEqual(firstWorld);
    expect(onDocumentsLoaded).toHaveBeenCalledWith(
      expect.objectContaining({
        storyboards: expect.objectContaining({
          boards: [{ id: "main-storyboard", title: "Main Storyboard" }],
        }),
      }),
      expect.objectContaining({ worldId: firstWorld.id, source: "open" }),
    );

    history.replaceState(null, "", "/?view=board&world=world-a#top");
    act(() => result.current.close());

    expect(result.current.world).toBeNull();
    expect(select).toHaveBeenLastCalledWith("");
    expect(location.search).toBe("?view=board");
    expect(location.hash).toBe("#top");
    await waitFor(() => expect(result.current.worlds).toEqual([refreshedWorld]));
  });

  it("publishes only the newest overlapping world load and ignores a closed load failure", async () => {
    vi.spyOn(quiltorClient.application.worlds, "list").mockResolvedValue({
      ok: true,
      worlds: [firstWorld, secondWorld],
    });
    vi.spyOn(quiltorClient.application.worlds, "open").mockImplementation(async (id) => ({
      ok: true,
      world: id === firstWorld.id ? firstWorld : secondWorld,
    }));
    const manuscriptA = deferred<ReturnType<typeof manuscript>>();
    const manuscriptB = deferred<ReturnType<typeof manuscript>>();
    const figuresA = deferred<typeof figures>();
    const figuresB = deferred<typeof figures>();
    const storyboardsA = deferred<typeof storyboards>();
    const storyboardsB = deferred<typeof storyboards>();
    vi.spyOn(quiltorClient.application.manuscript, "load")
      .mockReturnValueOnce(manuscriptA.promise)
      .mockReturnValueOnce(manuscriptB.promise);
    vi.spyOn(quiltorClient.application.storyWorld, "load")
      .mockReturnValueOnce(figuresA.promise)
      .mockReturnValueOnce(figuresB.promise);
    vi.spyOn(quiltorClient.application.storyboards, "load")
      .mockReturnValueOnce(storyboardsA.promise)
      .mockReturnValueOnce(storyboardsB.promise);

    const onDocumentsLoaded = vi.fn();
    const { result } = renderHook(() => useWorldSession(onDocumentsLoaded));
    await waitFor(() => expect(result.current.worlds).toEqual([firstWorld, secondWorld]));

    let openingA!: Promise<void>;
    act(() => {
      openingA = result.current.open(firstWorld.id);
    });
    await waitFor(() => expect(quiltorClient.application.manuscript.load).toHaveBeenCalledOnce());
    let openingB!: Promise<void>;
    act(() => {
      openingB = result.current.open(secondWorld.id);
    });
    await waitFor(() => expect(quiltorClient.application.manuscript.load).toHaveBeenCalledTimes(2));
    await act(async () => {
      manuscriptB.resolve(manuscript("B"));
      figuresB.resolve(figures);
      storyboardsB.resolve(storyboards);
      await openingB;
    });
    expect(result.current.world).toEqual(secondWorld);
    expect(onDocumentsLoaded).toHaveBeenCalledOnce();
    expect(onDocumentsLoaded).toHaveBeenLastCalledWith(
      expect.objectContaining({
        manuscript: expect.objectContaining({
          chapters: [expect.objectContaining({ title: "B" })],
        }),
      }),
      expect.objectContaining({ worldId: secondWorld.id, source: "open" }),
    );

    await act(async () => {
      manuscriptA.resolve(manuscript("A"));
      figuresA.resolve(figures);
      storyboardsA.resolve(storyboards);
      await openingA;
    });
    expect(result.current.world).toEqual(secondWorld);
    expect(onDocumentsLoaded).toHaveBeenCalledOnce();

    const closedManuscript = deferred<ReturnType<typeof manuscript>>();
    vi.mocked(quiltorClient.application.manuscript.load).mockReturnValueOnce(
      closedManuscript.promise,
    );
    vi.mocked(quiltorClient.application.storyWorld.load).mockResolvedValueOnce(figures);
    vi.mocked(quiltorClient.application.storyboards.load).mockResolvedValueOnce(storyboards);
    let openingClosed!: Promise<void>;
    act(() => {
      openingClosed = result.current.open(firstWorld.id);
    });
    await waitFor(() => expect(quiltorClient.application.manuscript.load).toHaveBeenCalledTimes(3));
    act(() => result.current.close());
    await act(async () => {
      closedManuscript.reject(new Error("late failure"));
      await openingClosed;
    });
    expect(result.current.world).toBeNull();
    expect(result.current.loadError).toBe("");
    expect(onDocumentsLoaded).toHaveBeenCalledOnce();
  });

  it("retries a created world's failed load without creating a duplicate", async () => {
    const created = { ...secondWorld, id: "created-world", title: "Neue Welt" };
    vi.spyOn(quiltorClient.application.worlds, "list").mockResolvedValue({ ok: true, worlds: [] });
    const create = vi
      .spyOn(quiltorClient.application.worlds, "create")
      .mockResolvedValue({ ok: true, world: created });
    const open = vi
      .spyOn(quiltorClient.application.worlds, "open")
      .mockResolvedValue({ ok: true, world: created });
    vi.spyOn(quiltorClient.application.manuscript, "load")
      .mockRejectedValueOnce(new Error("load failed"))
      .mockResolvedValueOnce(manuscript("Created"));
    vi.spyOn(quiltorClient.application.storyWorld, "load").mockResolvedValue(figures);
    vi.spyOn(quiltorClient.application.storyboards, "load").mockResolvedValue(storyboards);

    const onDocumentsLoaded = vi.fn();
    const { result } = renderHook(() => useWorldSession(onDocumentsLoaded));
    await waitFor(() => expect(result.current.worlds).toEqual([]));

    await act(async () => {
      await expect(result.current.create("Neue Welt", "remote")).rejects.toThrow("load failed");
    });
    expect(result.current.loadError).toBeTruthy();
    expect(result.current.world).toBeNull();

    await act(async () => result.current.create("Neue Welt", "remote"));
    expect(create).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledWith(created.id);
    expect(result.current.world).toEqual(created);
    expect(onDocumentsLoaded).toHaveBeenCalledOnce();
  });

  it("does not retain a created world that resolves after the session closes", async () => {
    const created = { ...secondWorld, id: "stale-created", title: "Späte Welt" };
    const firstCreate = deferred<{ ok: boolean; world: typeof created }>();
    vi.spyOn(quiltorClient.application.worlds, "list").mockResolvedValue({ ok: true, worlds: [] });
    const create = vi
      .spyOn(quiltorClient.application.worlds, "create")
      .mockReturnValueOnce(firstCreate.promise)
      .mockResolvedValueOnce({ ok: true, world: created });
    const open = vi.spyOn(quiltorClient.application.worlds, "open");
    vi.spyOn(quiltorClient.application.manuscript, "load").mockResolvedValue(manuscript("Created"));
    vi.spyOn(quiltorClient.application.storyWorld, "load").mockResolvedValue(figures);
    vi.spyOn(quiltorClient.application.storyboards, "load").mockResolvedValue(storyboards);

    const onDocumentsLoaded = vi.fn();
    const { result } = renderHook(() => useWorldSession(onDocumentsLoaded));
    await waitFor(() => expect(result.current.worlds).toEqual([]));
    let creating!: Promise<void>;
    act(() => {
      creating = result.current.create("Späte Welt", "remote");
      result.current.close();
    });
    await act(async () => {
      firstCreate.resolve({ ok: true, world: created });
      await creating;
    });
    expect(result.current.world).toBeNull();
    expect(onDocumentsLoaded).not.toHaveBeenCalled();

    await act(async () => result.current.create("Späte Welt", "remote"));
    expect(create).toHaveBeenCalledTimes(2);
    expect(open).not.toHaveBeenCalled();
    expect(result.current.world).toEqual(created);
  });

  it("does not revive a requested URL world after the initial catalog load is superseded", async () => {
    history.replaceState(null, "", `/?world=${firstWorld.id}`);
    const initialList = deferred<{ ok: boolean; worlds: (typeof firstWorld)[] }>();
    vi.spyOn(quiltorClient.application.worlds, "list")
      .mockReturnValueOnce(initialList.promise)
      .mockResolvedValueOnce({ ok: true, worlds: [firstWorld] });
    const open = vi.spyOn(quiltorClient.application.worlds, "open");
    const onDocumentsLoaded = vi.fn();

    const { result } = renderHook(() => useWorldSession(onDocumentsLoaded));
    act(() => result.current.close());
    await act(async () => {
      initialList.resolve({ ok: true, worlds: [firstWorld] });
      await initialList.promise;
    });

    expect(open).not.toHaveBeenCalled();
    expect(result.current.world).toBeNull();
    expect(location.search).toBe("");
  });

  it("reports the requested URL world as opening until its documents are loaded, not as a world selection", async () => {
    history.replaceState(null, "", `/?world=${firstWorld.id}`);
    vi.spyOn(quiltorClient.application.worlds, "list").mockResolvedValue({
      ok: true,
      worlds: [firstWorld],
    });
    vi.spyOn(quiltorClient.application.worlds, "open").mockResolvedValue({
      ok: true,
      world: firstWorld,
    });
    const manuscriptLoad = deferred<ReturnType<typeof manuscript>>();
    vi.spyOn(quiltorClient.application.manuscript, "load").mockReturnValue(manuscriptLoad.promise);
    vi.spyOn(quiltorClient.application.storyWorld, "load").mockResolvedValue(figures);
    vi.spyOn(quiltorClient.application.storyboards, "load").mockResolvedValue(storyboards);

    const { result } = renderHook(() => useWorldSession(vi.fn()));
    expect(result.current.opening).toBe(true);
    // The catalog is in, the world is not: the author is waiting for the world, and the
    // selection must not be what the page shows meanwhile.
    await waitFor(() => expect(result.current.worlds).toEqual([firstWorld]));
    expect(result.current.world).toBeNull();
    expect(result.current.opening).toBe(true);

    await act(async () => manuscriptLoad.resolve(manuscript("A")));
    await waitFor(() => expect(result.current.world).toEqual(firstWorld));
    expect(result.current.opening).toBe(false);
  });

  it("stops reporting a requested URL world as opening when it fails to load, or the author leaves", async () => {
    history.replaceState(null, "", `/?world=${firstWorld.id}`);
    vi.spyOn(quiltorClient.application.worlds, "list").mockResolvedValue({
      ok: true,
      worlds: [firstWorld],
    });
    vi.spyOn(quiltorClient.application.worlds, "open").mockRejectedValue(
      new Error("world.not_found"),
    );
    const failing = renderHook(() => useWorldSession(vi.fn()));
    await waitFor(() => expect(failing.result.current.loadError).not.toBe(""));
    expect(failing.result.current.opening).toBe(false);
    failing.unmount();

    history.replaceState(null, "", `/?world=${firstWorld.id}`);
    const list = deferred<{ ok: boolean; worlds: (typeof firstWorld)[] }>();
    vi.spyOn(quiltorClient.application.worlds, "list").mockReturnValue(list.promise);
    const leaving = renderHook(() => useWorldSession(vi.fn()));
    expect(leaving.result.current.opening).toBe(true);
    act(() => leaving.result.current.close());
    expect(leaving.result.current.opening).toBe(false);
  });

  it("does not publish an initial catalog error after a newer session action", async () => {
    const initialList = deferred<{ ok: boolean; worlds: (typeof firstWorld)[] }>();
    vi.spyOn(quiltorClient.application.worlds, "list")
      .mockReturnValueOnce(initialList.promise)
      .mockResolvedValueOnce({ ok: true, worlds: [firstWorld] });
    const onDocumentsLoaded = vi.fn();
    const { result } = renderHook(() => useWorldSession(onDocumentsLoaded));

    act(() => result.current.close());
    await act(async () => {
      initialList.reject(new Error("stale catalog failure"));
      await initialList.promise.catch(() => undefined);
    });

    expect(result.current.loadError).toBe("");
    expect(result.current.world).toBeNull();
  });

  it("keeps the newer world list when the list of an earlier leave answers late", async () => {
    const stale = deferred<{ ok: boolean; worlds: (typeof firstWorld)[] }>();
    const list = vi
      .spyOn(quiltorClient.application.worlds, "list")
      .mockResolvedValueOnce({ ok: true, worlds: [firstWorld] })
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({ ok: true, worlds: [secondWorld] });
    // One callback for every render: a new one would re-run the catalog load on each render.
    const onDocumentsLoaded = vi.fn();
    const { result } = renderHook(() => useWorldSession(onDocumentsLoaded));
    await waitFor(() => expect(result.current.worlds).toEqual([firstWorld]));

    act(() => result.current.close());
    act(() => result.current.close());
    await waitFor(() => expect(result.current.worlds).toEqual([secondWorld]));
    await act(async () => {
      stale.resolve({ ok: true, worlds: [refreshedWorld] });
      await stale.promise;
    });

    expect(list).toHaveBeenCalledTimes(3);
    expect(result.current.worlds).toEqual([secondWorld]);
  });

  it("does not show the failed list of an earlier leave after a newer one", async () => {
    const stale = deferred<{ ok: boolean; worlds: (typeof firstWorld)[] }>();
    vi.spyOn(quiltorClient.application.worlds, "list")
      .mockResolvedValueOnce({ ok: true, worlds: [firstWorld] })
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({ ok: true, worlds: [secondWorld] });
    // One callback for every render: a new one would re-run the catalog load on each render.
    const onDocumentsLoaded = vi.fn();
    const { result } = renderHook(() => useWorldSession(onDocumentsLoaded));
    await waitFor(() => expect(result.current.worlds).toEqual([firstWorld]));

    act(() => result.current.close());
    act(() => result.current.close());
    await waitFor(() => expect(result.current.worlds).toEqual([secondWorld]));
    await act(async () => {
      stale.reject(new Error("stale catalog failure"));
      await stale.promise.catch(() => undefined);
    });

    expect(result.current.loadError).toBe("");
  });

  it("opens the newly owned imported project without replacing or reopening another world", async () => {
    const imported = { ...firstWorld, id: "new-owned-id", title: "Importierte Welt" };
    vi.spyOn(quiltorClient.application.worlds, "list").mockResolvedValue({
      ok: true,
      worlds: [firstWorld, imported],
    });
    const open = vi.spyOn(quiltorClient.application.worlds, "open");
    const select = vi.spyOn(quiltorClient.application.worlds, "select");
    vi.spyOn(quiltorClient.application.manuscript, "load").mockResolvedValue({ chapters: [] });
    vi.spyOn(quiltorClient.application.storyWorld, "load").mockResolvedValue({
      nodes: [],
      edges: [],
    });
    vi.spyOn(quiltorClient.application.storyboards, "load").mockResolvedValue({
      boards: [],
      nodes: [],
      edges: [],
    });
    const onDocumentsLoaded = vi.fn();
    const { result } = renderHook(() => useWorldSession(onDocumentsLoaded));
    await waitFor(() => expect(result.current.worlds).toEqual([firstWorld, imported]));

    await act(() => result.current.projectImported(imported));

    expect(open).not.toHaveBeenCalled();
    expect(select).toHaveBeenCalledWith("new-owned-id");
    expect(result.current.world).toEqual(imported);
    expect(onDocumentsLoaded).toHaveBeenCalledOnce();
  });

  it("shows a new title in the list and in the open world, and keeps both when it is refused", async () => {
    const {
      worlds,
      manuscript: texts,
      storyWorld,
      storyboards: boards,
    } = quiltorClient.application;
    vi.spyOn(worlds, "list").mockResolvedValue({ ok: true, worlds: [firstWorld, secondWorld] });
    vi.spyOn(worlds, "open").mockResolvedValue({ ok: true, world: firstWorld });
    vi.spyOn(texts, "load").mockResolvedValue(manuscript("A"));
    vi.spyOn(storyWorld, "load").mockResolvedValue(figures);
    vi.spyOn(boards, "load").mockResolvedValue(storyboards);
    const renamed = { ...firstWorld, title: "Der Hafen" };
    vi.spyOn(worlds, "rename")
      .mockResolvedValueOnce({ ok: true, world: renamed })
      .mockRejectedValueOnce(new Error("refused"));
    const loaded = vi.fn();
    const { result } = renderHook(() => useWorldSession(loaded));
    await waitFor(() => expect(result.current.worlds).toHaveLength(2));
    await act(async () => result.current.open(firstWorld.id));

    await act(async () => result.current.rename(firstWorld.id, "Der Hafen"));
    expect(result.current.world).toEqual(renamed);
    expect(result.current.worlds).toEqual([renamed, secondWorld]);

    await act(async () => {
      await expect(result.current.rename(firstWorld.id, "Nein")).rejects.toThrow("refused");
    });
    expect(result.current.world).toEqual(renamed);
    expect(result.current.loadError).toBe("");
    // The text on the page was not loaded again.
    expect(loaded).toHaveBeenCalledOnce();
  });

  it("loads trash and refreshes both catalogs after restore", async () => {
    const trashed = { ...firstWorld, deletedAt: "2026-08-24T12:00:00.000Z" };
    vi.spyOn(quiltorClient.application.worlds, "list").mockResolvedValue({
      ok: true,
      worlds: [firstWorld],
    });
    vi.spyOn(quiltorClient.application.worlds, "listTrash")
      .mockResolvedValueOnce({ ok: true, worlds: [trashed] })
      .mockResolvedValueOnce({ ok: true, worlds: [] });
    const restore = vi
      .spyOn(quiltorClient.application.worlds, "restore")
      .mockResolvedValue({ ok: true });

    const { result } = renderHook(() => useWorldSession(vi.fn()));
    await waitFor(() => expect(result.current.worlds).toEqual([firstWorld]));
    await act(() => result.current.loadTrash());
    expect(result.current.trash).toEqual([trashed]);

    await act(() => result.current.restore(firstWorld.id));
    expect(restore).toHaveBeenCalledWith(firstWorld.id);
    expect(result.current.trash).toEqual([]);
    expect(result.current.worlds).toEqual([firstWorld]);
  });

  it("keeps trash visible and reports purge failures", async () => {
    const trashed = { ...firstWorld, deletedAt: "2026-08-24T12:00:00.000Z" };
    vi.spyOn(quiltorClient.application.worlds, "list").mockResolvedValue({ ok: true, worlds: [] });
    vi.spyOn(quiltorClient.application.worlds, "listTrash").mockResolvedValue({
      ok: true,
      worlds: [trashed],
    });
    vi.spyOn(quiltorClient.application.worlds, "purge").mockRejectedValue(new Error("blocked"));

    const { result } = renderHook(() => useWorldSession(vi.fn()));
    await waitFor(() => expect(result.current.worlds).toEqual([]));
    await act(() => result.current.loadTrash());
    await act(async () => {
      await expect(result.current.purge(firstWorld.id)).rejects.toThrow("blocked");
    });

    expect(result.current.trash).toEqual([trashed]);
    expect(result.current.trashError).toBeTruthy();
  });

  it("names the trash entry a permanent removal is meant for (D-410)", async () => {
    vi.spyOn(quiltorClient.application.worlds, "list").mockResolvedValue({ ok: true, worlds: [] });
    vi.spyOn(quiltorClient.application.worlds, "listTrash").mockResolvedValue({
      ok: true,
      worlds: [],
    });
    const purge = vi
      .spyOn(quiltorClient.application.worlds, "purge")
      .mockResolvedValue({ ok: true });

    const { result } = renderHook(() => useWorldSession(vi.fn()));
    await waitFor(() => expect(result.current.worlds).toEqual([]));
    await act(() => result.current.purge(firstWorld.id, "2026-08-24T12:00:00.000Z"));

    expect(purge).toHaveBeenCalledWith(firstWorld.id, "2026-08-24T12:00:00.000Z");
  });

  it("hands on whether a restore took a begun permanent removal back", async () => {
    const trashed = { ...firstWorld, deletedAt: "2026-08-24T12:00:00.000Z" };
    vi.spyOn(quiltorClient.application.worlds, "list").mockResolvedValue({ ok: true, worlds: [] });
    vi.spyOn(quiltorClient.application.worlds, "listTrash").mockResolvedValue({
      ok: true,
      worlds: [trashed],
    });
    const restore = vi
      .spyOn(quiltorClient.application.worlds, "restore")
      .mockResolvedValueOnce({ ok: true, purgeInterrupted: true })
      .mockResolvedValueOnce({ ok: true });
    const onDocumentsLoaded = vi.fn();
    const { result } = renderHook(() => useWorldSession(onDocumentsLoaded));
    await waitFor(() => expect(result.current.worlds).toEqual([]));

    await act(async () => {
      expect(await result.current.restore(firstWorld.id)).toEqual({ purgeInterrupted: true });
      expect(await result.current.restore(firstWorld.id)).toEqual({ purgeInterrupted: false });
    });
    expect(restore).toHaveBeenCalledTimes(2);
  });
  it("shows what the server holds after a command whose answer was lost", async () => {
    // The server did the work and the answer never came: the page must not keep showing the
    // world where it was (T-431).
    const trashed = { ...firstWorld, deletedAt: "2026-08-24T12:00:00.000Z" };
    const list = vi
      .spyOn(quiltorClient.application.worlds, "list")
      .mockResolvedValue({ ok: true, worlds: [firstWorld] });
    const listTrash = vi
      .spyOn(quiltorClient.application.worlds, "listTrash")
      .mockResolvedValue({ ok: true, worlds: [] });
    const lost = new TypeError("Failed to fetch");
    vi.spyOn(quiltorClient.application.worlds, "delete").mockRejectedValue(lost);
    vi.spyOn(quiltorClient.application.worlds, "restore").mockRejectedValue(lost);
    vi.spyOn(quiltorClient.application.worlds, "purge").mockRejectedValue(lost);

    // One callback for every render: a new one would re-run the catalog load on each render.
    const onDocumentsLoaded = vi.fn();
    const { result } = renderHook(() => useWorldSession(onDocumentsLoaded));
    await waitFor(() => expect(result.current.worlds).toEqual([firstWorld]));
    await act(() => result.current.loadTrash());
    expect(result.current.trash).toEqual([]);

    // The server has moved the world to the trash meanwhile.
    list.mockResolvedValue({ ok: true, worlds: [] });
    listTrash.mockResolvedValue({ ok: true, worlds: [trashed] });
    const listedBefore = list.mock.calls.length;
    await act(async () => {
      await expect(result.current.remove(firstWorld.id)).rejects.toThrow("Failed to fetch");
    });
    expect(list.mock.calls.length).toBe(listedBefore + 1);
    expect(result.current.worlds).toEqual([]);

    await act(async () => {
      await expect(result.current.restore(firstWorld.id)).rejects.toThrow("Failed to fetch");
    });
    expect(result.current.trash).toEqual([trashed]);

    listTrash.mockResolvedValue({ ok: true, worlds: [] });
    await act(async () => {
      await expect(result.current.purge(firstWorld.id)).rejects.toThrow("Failed to fetch");
    });
    expect(result.current.trash).toEqual([]);
    expect(result.current.trashError).toBeTruthy();
  });
  describe("the key of a create request (T-431)", () => {
    const created = { ...secondWorld, id: "created-world", title: "Neue Welt" };
    const lost = new TypeError("Failed to fetch");

    function arrange() {
      vi.spyOn(quiltorClient.application.worlds, "list").mockResolvedValue({
        ok: true,
        worlds: [],
      });
      let counter = 0;
      vi.spyOn(quiltorClient.application.worlds, "createRequestKey").mockImplementation(
        () => `key-${++counter}-abcdef`,
      );
      vi.spyOn(quiltorClient.application.worlds, "open").mockResolvedValue({
        ok: true,
        world: created,
      });
      vi.spyOn(quiltorClient.application.manuscript, "load").mockResolvedValue(manuscript("N"));
      vi.spyOn(quiltorClient.application.storyWorld, "load").mockResolvedValue(figures);
      vi.spyOn(quiltorClient.application.storyboards, "load").mockResolvedValue(storyboards);
      return vi.spyOn(quiltorClient.application.worlds, "create");
    }

    async function session() {
      const hook = renderHook(() => useWorldSession(vi.fn()));
      await waitFor(() => expect(hook.result.current.worlds).toEqual([]));
      return hook.result;
    }

    it("sends the same key again after a lost answer and a new one for the next creation", async () => {
      const create = arrange();
      create
        .mockRejectedValueOnce(lost)
        .mockResolvedValueOnce({ ok: true, world: created })
        .mockResolvedValueOnce({ ok: true, world: created });
      const result = await session();
      await act(async () => {
        await expect(result.current.create("Neue Welt", "")).rejects.toThrow("Failed to fetch");
      });
      await act(async () => result.current.create("Neue Welt", ""));
      // The same title once more, as a second creation of the author's own.
      await act(async () => result.current.create("Neue Welt", ""));
      expect(create.mock.calls.map((call) => call[2])).toEqual([
        "key-1-abcdef",
        "key-1-abcdef",
        "key-2-abcdef",
      ]);
    });

    it("takes a new key when the title changes after a lost answer", async () => {
      const create = arrange();
      create.mockRejectedValueOnce(lost).mockResolvedValueOnce({ ok: true, world: created });
      const result = await session();
      await act(async () => {
        await expect(result.current.create("Eins", "")).rejects.toThrow();
      });
      await act(async () => result.current.create("Zwei", ""));
      expect(create.mock.calls.map((call) => call[2])).toEqual(["key-1-abcdef", "key-2-abcdef"]);
    });

    it("takes a new key once when an earlier attempt blocks the request", async () => {
      const create = arrange();
      create
        .mockRejectedValueOnce(new ApplicationGatewayError("blockiert", "world.request_claimed"))
        .mockResolvedValueOnce({ ok: true, world: created });
      const result = await session();
      await act(async () => result.current.create("Neue Welt", ""));
      expect(create.mock.calls.map((call) => call[2])).toEqual(["key-1-abcdef", "key-2-abcdef"]);
      expect(result.current.world).toEqual(created);
      expect(result.current.loadError).toBe("");
    });

    it("tries only once more, then the error stays", async () => {
      const create = arrange();
      create.mockRejectedValue(new ApplicationGatewayError("blockiert", "world.request_claimed"));
      const result = await session();
      await act(async () => {
        await expect(result.current.create("Neue Welt", "")).rejects.toThrow("blockiert");
      });
      expect(create).toHaveBeenCalledTimes(2);
      expect(result.current.loadError).toBe("blockiert");
    });

    it("does not take another error for a blocked request", async () => {
      const create = arrange();
      create.mockRejectedValue(new ApplicationGatewayError("kaputt", "storage.full"));
      const result = await session();
      await act(async () => {
        await expect(result.current.create("Neue Welt", "")).rejects.toThrow("kaputt");
      });
      expect(create).toHaveBeenCalledOnce();
    });

    it("starts a new request after another world was opened", async () => {
      const create = arrange();
      create.mockRejectedValueOnce(lost).mockResolvedValueOnce({ ok: true, world: created });
      const result = await session();
      await act(async () => {
        await expect(result.current.create("Neue Welt", "")).rejects.toThrow();
      });
      await act(async () => result.current.open(created.id));
      await act(async () => result.current.close());
      await act(async () => result.current.create("Neue Welt", ""));
      expect(create.mock.calls.map((call) => call[2])).toEqual(["key-1-abcdef", "key-2-abcdef"]);
    });
  });
  it("binds loaded documents to exactly the selection that loaded them", async () => {
    vi.spyOn(quiltorClient.application.worlds, "list").mockResolvedValue({
      ok: true,
      worlds: [firstWorld, secondWorld],
    });
    vi.spyOn(quiltorClient.application.worlds, "open").mockImplementation(async (id) => ({
      ok: true,
      world: id === firstWorld.id ? firstWorld : secondWorld,
    }));
    vi.spyOn(quiltorClient.application.manuscript, "load").mockResolvedValue(manuscript("A"));
    vi.spyOn(quiltorClient.application.storyWorld, "load").mockResolvedValue(figures);
    vi.spyOn(quiltorClient.application.storyboards, "load").mockResolvedValue(storyboards);
    const onDocumentsLoaded = vi.fn();
    const { result } = renderHook(() => useWorldSession(onDocumentsLoaded));
    await waitFor(() => expect(result.current.worlds).toEqual([firstWorld, secondWorld]));
    const lastBinding = () => onDocumentsLoaded.mock.lastCall?.[1];

    await act(async () => result.current.open(firstWorld.id));
    const bindingA = lastBinding();
    expect(bindingA).toMatchObject({ worldId: firstWorld.id });
    expect(result.current.isSelected(bindingA)).toBe(true);

    act(() => result.current.close());
    expect(result.current.isSelected(bindingA)).toBe(false);

    await act(async () => result.current.open(firstWorld.id));
    const reopenedA = lastBinding();
    expect(result.current.isSelected(bindingA)).toBe(false);
    expect(result.current.isSelected(reopenedA)).toBe(true);

    await act(async () => result.current.open(secondWorld.id));
    expect(result.current.isSelected(reopenedA)).toBe(false);
    expect(result.current.isSelected(lastBinding())).toBe(true);
  });

  it.each([
    { unsaved: true, discards: 0 },
    { unsaved: false, discards: 1 },
  ])(
    "leaving a preview with unsaved changes: $unsaved discards it $discards times",
    async ({ unsaved, discards }) => {
      const preview = { ...firstWorld, origin: "example" as const, preview: true as const };
      vi.spyOn(quiltorClient.application.worlds, "list").mockResolvedValue({
        ok: true,
        worlds: [],
      });
      vi.spyOn(quiltorClient.application.worlds, "openExample").mockResolvedValue({
        ok: true,
        world: preview,
      });
      const discard = vi
        .spyOn(quiltorClient.application.worlds, "discardPreview")
        .mockImplementation(() => {});
      vi.spyOn(quiltorClient.application.manuscript, "load").mockResolvedValue({ chapters: [] });
      vi.spyOn(quiltorClient.application.storyWorld, "load").mockResolvedValue(figures);
      vi.spyOn(quiltorClient.application.storyboards, "load").mockResolvedValue(storyboards);

      const { result } = renderHook(() => useWorldSession(vi.fn(), () => unsaved));
      await waitFor(() => expect(result.current.worlds).toEqual([]));
      await act(async () => result.current.openExample("de"));
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      expect(discard).not.toHaveBeenCalled();
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false }));
      expect(discard).toHaveBeenCalledTimes(discards);
      discard.mockClear();
      act(() => result.current.close());
      expect(discard).toHaveBeenCalledTimes(discards);
    },
  );

  it("discards an unchanged example preview when leaving it, and keeps it once it is real", async () => {
    const preview = { ...firstWorld, origin: "example" as const, preview: true as const };
    vi.spyOn(quiltorClient.application.worlds, "list").mockResolvedValue({
      ok: true,
      worlds: [],
    });
    vi.spyOn(quiltorClient.application.worlds, "openExample").mockResolvedValue({
      ok: true,
      world: preview,
    });
    const discard = vi
      .spyOn(quiltorClient.application.worlds, "discardPreview")
      .mockImplementation(() => {});
    vi.spyOn(quiltorClient.application.manuscript, "load").mockResolvedValue({ chapters: [] });
    vi.spyOn(quiltorClient.application.storyWorld, "load").mockResolvedValue(figures);
    vi.spyOn(quiltorClient.application.storyboards, "load").mockResolvedValue(storyboards);

    // One callback for every render: a new one would re-run the catalog load on each render.
    const onDocumentsLoaded = vi.fn();
    const { result } = renderHook(() => useWorldSession(onDocumentsLoaded));
    await waitFor(() => expect(result.current.worlds).toEqual([]));

    await act(async () => result.current.openExample("de"));
    expect(result.current.world).toEqual(preview);
    act(() => result.current.close());
    expect(discard).toHaveBeenCalledWith(preview.id);

    discard.mockClear();
    await act(async () => result.current.openExample("de"));
    // The save that made it real hands the world back without the preview mark.
    act(() => result.current.adoptWorld({ ...firstWorld, origin: "example", title: "Welt A (2)" }));
    expect(result.current.world).toMatchObject({ title: "Welt A (2)", origin: "example" });
    expect(result.current.world?.preview).toBeUndefined();
    act(() => result.current.close());
    expect(discard).not.toHaveBeenCalled();
  });
});

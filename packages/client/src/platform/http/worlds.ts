import { ApplicationGatewayError, type WorldsGateway } from "../application";
import type { WorldInfoWireV1 } from "../contracts/v1/worlds";
import {
  decodeDamagedWorldSourcesV2,
  decodeTrashedWorldInfoV1,
  decodeWorldInfoV1,
} from "../contracts/v1/worlds";
import { hasPendingUpload } from "./placeMaps";
import {
  type HttpApplicationState,
  newRequestKey,
  postJson,
  requestJson,
  selectWorld,
} from "./request";

async function postForWorld(url: string, body: object) {
  const wire = await postJson<{ ok: boolean; world: WorldInfoWireV1 }>(url, body);
  return { ...wire, world: decodeWorldInfoV1(wire.world) };
}

export function createWorldsHttpGateway(state: HttpApplicationState): WorldsGateway {
  return {
    select: (id: string) => {
      selectWorld(state, id);
    },
    list: async () => {
      const wire = await requestJson<{ ok: boolean; worlds: WorldInfoWireV1[] }>("/api/worlds");
      return { ...wire, worlds: wire.worlds.map(decodeWorldInfoV1) };
    },
    listTrash: async () => {
      const wire = await requestJson<{ ok: boolean; worlds: WorldInfoWireV1[] }>(
        "/api/worlds/trash",
      );
      return {
        ...wire,
        worlds: wire.worlds.map(decodeTrashedWorldInfoV1),
      };
    },
    open: (id: string) =>
      postForWorld("/api/worlds/open", {
        id,
      }),
    createRequestKey: newRequestKey,
    create: (title: string, backupUrl: string, requestKey?: string) =>
      postForWorld("/api/worlds/create", {
        title,
        backupUrl,
        ...(requestKey ? { requestKey } : {}),
      }),
    rename: (id: string, title: string) => postForWorld("/api/worlds/rename", { id, title }),
    delete: (id: string) =>
      postJson<{ ok: boolean; already?: boolean }>("/api/worlds/delete", { id }),
    restore: (id: string) =>
      postJson<{ ok: boolean; already?: boolean; purgeInterrupted?: boolean }>(
        "/api/worlds/restore",
        { id },
      ),
    damagedSources: async (id: string) =>
      decodeDamagedWorldSourcesV2(
        await requestJson<unknown>(`/api/backups/damaged?world=${encodeURIComponent(id)}`),
      ),
    restoreDamaged: (id, source, ref, requestKey) =>
      postJson<{ ok: boolean }>(
        "/api/backups/damaged/restore",
        { worldId: id, source, ref },
        undefined,
        { "Idempotency-Key": requestKey },
      ),
    lookUp: async (id: string) => {
      try {
        // A light read that goes through the server's lookup of the world, and only that.
        await requestJson<unknown>(`/api/revisions?world=${encodeURIComponent(id)}`);
        return "there";
      } catch (error) {
        return error instanceof ApplicationGatewayError && error.code === "request.not_found"
          ? "gone"
          : "unclear";
      }
    },
    purgeDamaged: (id: string) =>
      postJson<{ ok: boolean; already?: boolean }>("/api/worlds/purge-damaged", { id }),
    purge: (id: string, deletedAt?: string) =>
      postJson<{ ok: boolean; already?: boolean }>("/api/worlds/purge", {
        id,
        ...(deletedAt ? { deletedAt } : {}),
      }),
    openExample: (lang: string) => postForWorld("/api/worlds/open-example", { lang }),
    discardPreview: (id: string) => {
      if (hasPendingUpload(state, id)) return;
      // keepalive, so it still goes out while the page is being left. JSON, because the
      // server refuses every other content type on a write (F-214-11).
      void fetch("/api/worlds/discard-preview", {
        method: "POST",
        keepalive: true,
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      }).catch(() => undefined);
    },
  };
}

import {
  ApplicationGatewayError,
  type PlaceMapsGateway,
  type StoredMapImage,
} from "../application";
import { currentMessages } from "./locale";
import { type HttpApplicationState, requestJson, withWorldQuery } from "./request";

const uploads = new WeakMap<HttpApplicationState, Map<string, number>>();

/** An upload is the author's change too: a preview must not be discarded under it (T-430). */
export function hasPendingUpload(state: HttpApplicationState, worldId: string): boolean {
  return (uploads.get(state)?.get(worldId) ?? 0) > 0;
}

function countUpload(state: HttpApplicationState, worldId: string, change: 1 | -1): void {
  const counts = uploads.get(state) ?? new Map<string, number>();
  counts.set(worldId, (counts.get(worldId) ?? 0) + change);
  uploads.set(state, counts);
}

/**
 * Uploads travel base64-encoded inside a JSON body rather than as multipart.
 *
 * The server accepts no other content type, and that is deliberate: a browser
 * form can only send text/plain, urlencoded or multipart, so refusing those is
 * what makes a cross-site post impossible. The encoding costs a third, once per
 * image, instead of on every save.
 */
export function createPlaceMapsHttpGateway(state: HttpApplicationState): PlaceMapsGateway {
  return {
    store: async (content: Blob) => {
      const worldId = state.activeWorldId;
      countUpload(state, worldId, 1);
      try {
        return await requestJson<StoredMapImage>(withWorldQuery(state, "/api/place-maps"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ data: await base64(content) }),
        });
      } catch (error) {
        if (error instanceof ApplicationGatewayError && error.code === "request.invalid") {
          throw new ApplicationGatewayError(currentMessages().placeMapInvalidRequest, error.code, {
            category: error.category,
            params: error.params,
            retryable: error.retryable,
          });
        }
        throw error;
      } finally {
        countUpload(state, worldId, -1);
      }
    },
    sourceUrl: (imageId: string) =>
      withWorldQuery(state, `/api/place-map?id=${encodeURIComponent(imageId)}`),
  };
}

async function base64(content: Blob): Promise<string> {
  const bytes = new Uint8Array(await content.arrayBuffer());
  // Chunked because spreading a multi-megabyte array into `apply` overflows the
  // call stack, which is a crash rather than a failed upload.
  const chunkSize = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

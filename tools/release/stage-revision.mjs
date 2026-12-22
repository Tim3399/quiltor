// Shared by stage-exports.mjs and stage-rundgang.mjs.

// A compressing proxy weakens or extends the tag ("0" -> W/"0", "0-zstd"); the client accepts both.
export function revisionOf(response) {
  const match = /^(?:W\/)?"(\d+)(?:-(?:gzip|zstd|br))?"$/.exec(
    response.headers.get("etag") ?? '"0"',
  );
  if (!match) throw new Error(`unexpected ETag ${response.headers.get("etag")}`);
  return Number(match[1]);
}

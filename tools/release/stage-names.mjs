// The names of what one run of the version stage makes, and may remove (versions-stufe.mjs).

/** The stage removes these containers and this volume by force: only names of its own form. */
const STAGE_PREFIX = /^t364-[a-z0-9-]*$/;

export function stageNames(prefix) {
  if (!STAGE_PREFIX.test(prefix)) {
    throw new Error(
      `--prefix must be t364- with nothing but a-z, 0-9 and - after it, not "${prefix}".`,
    );
  }
  return {
    app: `${prefix}app`,
    proxy: `${prefix}proxy`,
    network: `${prefix}net`,
    volume: `${prefix}data`,
    // With the prefix too: two stages side by side must not test each other's image.
    image: `quiltor:${prefix}vorlauf`,
  };
}

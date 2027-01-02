/**
 * Brings the files of a part of the application before the part is imported. It stands in for
 * Vite's own preload helper in the build (`vite.config.ts`), which loads each file only once:
 *
 * - Browsers remember a module that could not be fetched for the life of the page, one it only
 *   builds on included. So every script is fetched first, and imported when all have arrived.
 * - A style file that failed is asked for again with the next try, and the part waits for it.
 */

const arrivals = new Map<string, Promise<unknown>>();

/** What the page itself has started with is there. */
const startedWith = (url: string) =>
  [...document.querySelectorAll<HTMLLinkElement | HTMLScriptElement>("link[href],script[src]")]
    .map((element) => ("href" in element ? element.href : element.src))
    .includes(url);

/** Reads it to its end: only then does the import find it in the browser's cache. */
async function fetchScript(url: string) {
  const answer = await fetch(url);
  if (!answer.ok) throw new Error(`${url}: HTTP ${answer.status}`);
  await answer.arrayBuffer();
}

function addStyles(url: string) {
  return new Promise<void>((resolve, reject) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.crossOrigin = "";
    link.href = url;
    link.onload = () => resolve();
    link.onerror = () => {
      link.remove();
      reject(new Error(`${url}: the styles could not be loaded`));
    };
    document.head.append(link);
  });
}

function arrive(file: string) {
  const url = new URL(`/${file}`, location.origin).href;
  const known = arrivals.get(url);
  if (known) return known;
  const arrival = startedWith(url)
    ? Promise.resolve()
    : url.endsWith(".css")
      ? addStyles(url)
      : fetchScript(url);
  arrivals.set(url, arrival);
  arrival.catch(() => arrivals.delete(url));
  return arrival;
}

/** `files` are all files the import needs, from the root of the site. */
export async function importPart<Module>(
  load: () => Promise<Module>,
  files: readonly string[] = [],
): Promise<Module> {
  await Promise.all(files.map(arrive));
  return load();
}

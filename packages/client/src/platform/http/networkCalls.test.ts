import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NetworkFailure } from "../application";
import { createPlatformGateway } from "../createPlatformGateway";
import { createHttpApplicationGateway } from ".";

const SOURCES = resolve(process.cwd(), "packages/client/src");
const UNREACHABLE =
  "Quiltor ist gerade nicht erreichbar. Prüfe deine Verbindung und versuche es erneut.";

/**
 * The calls that go without `fetchOrFail`, and how many: none of their failures reaches the
 * author as the browser's text. Anything else would show "Failed to fetch" (T-425).
 */
const WITHOUT_WRAPPER: Record<string, number> = {
  // The wrapper itself.
  "platform/http/request.ts": 1,
  // Retried by the relay loop, then worded by the job's code.
  "platform/http/assistantRelay.ts": 3,
  // Answers `{ kind: "network" }`, worded by the engine.
  "platform/http/providerCall.ts": 1,
  // Leaving the page: silent on purpose.
  "platform/http/worlds.ts": 1,
};

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.(test|story)\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/**
 * Each source file's name and code, comments left out. Read once while this file loads: on a
 * slow disk the reading alone can take longer than one test or hook may (T-514).
 */
const SOURCE_CODE = sourceFiles(SOURCES).map((path) => ({
  name: relative(SOURCES, path).replaceAll("\\", "/"),
  code: readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/.*$/gm, ""),
}));

/** How often each source file matches. */
function mentions(pattern: RegExp): Record<string, number> {
  const found: Record<string, number> = {};
  for (const { name, code } of SOURCE_CODE) {
    const count = code.match(pattern)?.length ?? 0;
    if (count) found[name] = count;
  }
  return found;
}

describe("calls to the network", () => {
  it("go through fetchOrFail, so no browser text reaches the author", () => {
    expect(mentions(/\bfetch\s*\(|\b(?:window|globalThis|self)\.fetch\b/g)).toEqual(
      WITHOUT_WRAPPER,
    );
  });

  it("read a download through readBlob", () => {
    expect(mentions(/\.blob\s*\(/g)).toEqual({ "platform/http/request.ts": 1 });
  });

  it("use no other way out to the network", () => {
    expect(mentions(/\bXMLHttpRequest\b|\bnew EventSource\b|\bnew WebSocket\b/g)).toEqual({});
  });
});

describe("a lost connection", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  const application = () => createHttpApplicationGateway(createPlatformGateway());
  const file = () => new Blob(["x"]);
  const calls: Record<string, () => Promise<unknown>> = {
    "worlds list": () => application().worlds.list(),
    "worlds open": () => application().worlds.open("w"),
    "worlds trash": () => application().worlds.listTrash(),
    "history log": () => application().history.log(),
    "backup list": () => application().backup.list(),
    "backup status": () => application().backup.status(),
    "synchronization status": () => application().synchronization.status(),
    "document load": () => application().manuscript.load(),
    "document save": () => application().manuscript.save({ chapters: [] }),
    "project export": () => application().projectTransfer.exportProject("w"),
    "project preview": () => application().projectTransfer.preview(file()),
    "manuscript export preview": () => application().documents.previewManuscriptExport("epub"),
    "book PDF": () => application().documents.renderBookPdf(),
    "sign out": () => application().identity.logout(),
    "assistant status": () => application().assistant.status(),
  };

  it.each(Object.entries(calls))("is worded for the author: %s", async (_name, call) => {
    const lost = new TypeError("Failed to fetch");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(lost));
    const failure = await call().catch((error) => error);
    expect(failure).toBeInstanceOf(NetworkFailure);
    expect(failure).toMatchObject({ message: UNREACHABLE, cause: lost });
  });

  it("is worded when it drops in the middle of a download", async () => {
    const lost = new TypeError("network error");
    const response = new Response("x");
    vi.spyOn(response, "blob").mockRejectedValue(lost);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    const failure = await application()
      .projectTransfer.exportProject("w")
      .catch((error) => error);
    expect(failure).toMatchObject({ message: UNREACHABLE, cause: lost });
  });

  it("follows the interface language", async () => {
    localStorage.setItem("quiltor-interface-language", "en");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    await expect(application().worlds.list()).rejects.toThrow(
      "Quiltor can't be reached right now. Check your connection and try again.",
    );
  });

  it("is not claimed for a mistake of our own", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}")));
    const failure = await application()
      .worlds.list()
      .catch((error) => error);
    expect(failure).toBeInstanceOf(TypeError);
    expect(failure).not.toBeInstanceOf(NetworkFailure);
  });
});

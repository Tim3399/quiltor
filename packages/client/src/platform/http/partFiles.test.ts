import { afterEach, beforeEach, expect, it, vi } from "vitest";

const server = vi.fn<(url: string) => Promise<Response>>();
let importPart: typeof import("./partFiles").importPart;
const styles = () => [...document.head.querySelectorAll<HTMLLinkElement>("link[href$='.css']")];

beforeEach(async () => {
  vi.resetModules();
  ({ importPart } = await import("./partFiles"));
  server.mockReset().mockImplementation(async () => new Response("code"));
  vi.stubGlobal("fetch", server);
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.head.replaceChildren();
});

it("imports a part only when all its files are there, and asks for a missing one again", async () => {
  const load = vi.fn(async () => "part");
  server.mockImplementation(
    async (url) => new Response("", { status: url.endsWith("b.js") ? 404 : 200 }),
  );
  await expect(importPart(load, ["assets/a.js", "assets/b.js"])).rejects.toThrow("HTTP 404");
  expect(load).not.toHaveBeenCalled();
  server.mockReset().mockImplementation(async () => new Response("code"));
  await expect(importPart(load, ["assets/a.js", "assets/b.js"])).resolves.toBe("part");
  expect(server.mock.calls).toEqual([[`${location.origin}/assets/b.js`]]);
});

it("waits for the styles, and asks for them again after a failure", async () => {
  const load = vi.fn(async () => "part");
  const first = importPart(load, ["assets/a.css"]);
  styles()[0]?.dispatchEvent(new Event("error"));
  await expect(first).rejects.toThrow("styles could not be loaded");
  expect(styles()).toHaveLength(0);
  const second = importPart(load, ["assets/a.css"]);
  expect(load).not.toHaveBeenCalled();
  styles()[0]?.dispatchEvent(new Event("load"));
  await expect(second).resolves.toBe("part");
  await importPart(load, ["assets/a.css"]);
  expect(styles()).toHaveLength(1);
});

it("does not ask for what the page has started with", async () => {
  document.head.innerHTML = '<link rel="modulepreload" href="/assets/i18n.js">';
  await importPart(async () => "part", ["assets/i18n.js"]);
  expect(server).not.toHaveBeenCalled();
});

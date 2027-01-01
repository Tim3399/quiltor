import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const loadSmallGarden = vi.hoisted(() => vi.fn());
vi.mock("../../modules/garden", () => ({
  loadSmallGarden,
  loadGardenDialog: async () => ({ default: () => null }),
}));

const garden = { grown: 1, resting: false, minimum: 100, wordsLeft: 60, grewToday: false };
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 60)));
const arrives = async () => ({ default: () => <p>garden</p> });

/** The slot of a page that has just started: what was loaded, or failed, is kept per page. */
async function startPage() {
  vi.resetModules();
  const { GardenSlot } = await import("./GardenSlot");
  return () => render(<GardenSlot garden={garden} textReady onOpen={() => undefined} />);
}

beforeEach(() => {
  loadSmallGarden.mockReset().mockImplementation(arrives);
  vi.stubGlobal("location", { hostname: "quiltor.example" });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("asks for nothing without a connection and takes no place", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const view = (await startPage())();
  await waitFor(() => expect(view.container).toBeEmptyDOMElement());
  expect(loadSmallGarden).not.toHaveBeenCalled();
});

it("gives its place back when its files do not come, and does not try again on this page", async () => {
  loadSmallGarden.mockRejectedValueOnce(new Error("broken off"));
  const openList = await startPage();
  const view = openList();
  await waitFor(() => expect(view.container).toBeEmptyDOMElement());
  fireEvent.online(window);
  await settle();
  expect(view.container).toBeEmptyDOMElement();
  view.unmount();
  const again = openList();
  await waitFor(() => expect(again.container).toBeEmptyDOMElement());
  expect(loadSmallGarden).toHaveBeenCalledOnce();
});

it.each(["localhost", "127.0.0.1", "[::1]"])(
  "asks a server at %s without a network",
  async (hostname) => {
    vi.stubGlobal("location", { hostname });
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const view = (await startPage())();
    await waitFor(() => expect(view.container).toHaveTextContent("garden"));
  },
);

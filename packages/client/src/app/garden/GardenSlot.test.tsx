import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { GardenSlot } from "./GardenSlot";
import { loadGarden } from "./gardenParts";

const loadSmallGarden = vi.hoisted(() => vi.fn());
vi.mock("../../modules/garden", async (original) => {
  const garden = await original<typeof import("../../modules/garden")>();
  return { ...garden, loadSmallGarden: loadSmallGarden.mockImplementation(garden.loadSmallGarden) };
});

afterEach(cleanup);
// Read ahead: how long the test runner takes for the files is not what is tested here.
beforeAll(async () => {
  const garden =
    await vi.importActual<typeof import("../../modules/garden")>("../../modules/garden");
  await Promise.all([garden.loadSmallGarden(), garden.loadGardenDialog()]);
}, 60_000);

const garden = {
  grown: 1,
  resting: false,
  minimum: 100,
  wordsLeft: 60,
  grewToday: false,
};
const onOpen = vi.fn();
const slot = (more: Partial<typeof garden> = {}, textReady = true) => (
  <I18nProvider>
    <GardenSlot garden={{ ...garden, ...more }} textReady={textReady} onOpen={onOpen} />
  </I18nProvider>
);
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 60)));

it("keeps the place of the small garden and asks for nothing before the text stands", async () => {
  const view = render(slot({}, false));
  await settle();
  expect(loadSmallGarden).not.toHaveBeenCalled();
  expect(view.container.querySelector(".garden-slot")).toBeInTheDocument();
  expect(screen.queryByRole("button")).toBeNull();

  view.rerender(slot());
  expect(loadSmallGarden).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("button", { name: /^Schreibgarten: 1 Tag gewachsen/ }));
  expect(onOpen).toHaveBeenCalledOnce();
});

it("shows the garden at once when the list opens again, and nothing before the first day", async () => {
  await loadGarden();
  const view = render(slot());
  expect(screen.getByRole("button", { name: /^Schreibgarten/ })).toBeInTheDocument();
  view.rerender(slot({ grown: 0 }));
  expect(view.container).toBeEmptyDOMElement();
});

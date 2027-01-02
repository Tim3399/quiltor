import { act, fireEvent, render, screen } from "@testing-library/react";
import { Suspense } from "react";
import { expect, it, vi } from "vitest";
import { type MissingPartProps, preloadable } from "./preloadable";

const module = { default: ({ name }: { name: string }) => <p>{name}</p> };

const Missing = ({ name, onRetry }: { name: string } & MissingPartProps) => (
  <button type="button" onClick={() => void onRetry().catch(() => {})}>
    {name} is missing
  </button>
);

function shown(Component: ReturnType<typeof preloadable<{ name: string }>>) {
  return render(
    <Suspense fallback={<p>loading</p>}>
      <Component name="dialog" />
    </Suspense>,
  );
}

it("shows a component that is loaded ahead without waiting", async () => {
  const Component = preloadable(async () => module, Missing);
  await Component.preload();
  shown(Component);
  expect(screen.getByText("dialog")).toBeVisible();
  expect(screen.queryByText("loading")).toBeNull();
});

it("loads when shown, also after loading ahead has failed", async () => {
  const load = vi.fn(async () => module).mockRejectedValueOnce(new Error("offline"));
  const Component = preloadable(load, Missing);
  await expect(Component.preload()).rejects.toThrow("offline");
  shown(Component);
  expect(screen.getByText("loading")).toBeVisible();
  expect(await screen.findByText("dialog")).toBeVisible();
});

const missing = () => screen.findByRole("button", { name: "dialog is missing" });

it("leaves a message in its place until a further try brings it (T-709)", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const offline = new Error("offline");
  const load = vi.fn(async () => module).mockRejectedValueOnce(offline);
  load.mockRejectedValueOnce(offline);
  shown(preloadable(load, Missing));
  fireEvent.click(await missing());
  await act(async () => {});
  expect(load).toHaveBeenCalledTimes(2);
  fireEvent.click(await missing());
  expect(await screen.findByText("dialog")).toBeVisible();
  expect(screen.queryByRole("button")).toBeNull();
});

it("loads anew when it is opened again after a failure", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const load = vi.fn(async () => module).mockRejectedValueOnce(new Error("offline"));
  const Component = preloadable(load, Missing);
  const first = shown(Component);
  await missing();
  first.unmount();
  shown(Component);
  expect(await screen.findByText("dialog")).toBeVisible();
});

it("does not take a defect of the part for missing files", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const Broken = () => {
    throw new Error("defect");
  };
  const Component = preloadable<{ name: string }>(async () => ({ default: Broken }), Missing);
  await Component.preload();
  expect(() => shown(Component)).toThrow("defect");
});

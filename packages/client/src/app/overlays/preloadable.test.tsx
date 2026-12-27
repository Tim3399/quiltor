import { render, screen } from "@testing-library/react";
import { Suspense } from "react";
import { expect, it, vi } from "vitest";
import { preloadable } from "./preloadable";

const module = { default: ({ name }: { name: string }) => <p>{name}</p> };

function shown(Component: ReturnType<typeof preloadable<{ name: string }>>) {
  render(
    <Suspense fallback={<p>loading</p>}>
      <Component name="dialog" />
    </Suspense>,
  );
}

it("shows a component that is loaded ahead without waiting", async () => {
  const Component = preloadable(async () => module);
  await Component.preload();
  shown(Component);
  expect(screen.getByText("dialog")).toBeVisible();
  expect(screen.queryByText("loading")).toBeNull();
});

it("loads when shown, also after loading ahead has failed", async () => {
  const load = vi.fn(async () => module).mockRejectedValueOnce(new Error("offline"));
  const Component = preloadable(load);
  await expect(Component.preload()).rejects.toThrow("offline");
  shown(Component);
  expect(screen.getByText("loading")).toBeVisible();
  expect(await screen.findByText("dialog")).toBeVisible();
});

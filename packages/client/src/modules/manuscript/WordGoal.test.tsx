import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { TestProviders } from "./TextWorkspace.testSupport";
import { WordGoal } from "./WordGoal";

afterEach(cleanup);

const onChange = vi.fn<(target: number | undefined) => void>();

function Stateful({ start, words = 800 }: { start?: number; words?: number }) {
  const [target, setTarget] = useState(start);
  return (
    <TestProviders>
      <WordGoal
        label="Ziel"
        progressLabel="Fortschritt"
        target={target}
        max={1_000_000}
        words={words}
        onChange={(next) => {
          onChange(next);
          setTarget(next);
        }}
      />
      <button type="button" onClick={() => setTarget(start)}>
        undo
      </button>
    </TestProviders>
  );
}

const field = () => screen.getByRole("spinbutton", { name: "Ziel" });
const enter = (value: string) => fireEvent.change(field(), { target: { value } });

it("sets a goal and takes it away again with an empty field", () => {
  onChange.mockClear();
  render(<Stateful />);
  expect(screen.queryByRole("progressbar")).toBeNull();
  enter("2000");
  expect(onChange).toHaveBeenLastCalledWith(2000);
  expect(screen.getByRole("progressbar", { name: "Fortschritt" })).toHaveAttribute(
    "aria-valuetext",
    "800 von 2.000 Wörtern (40 %)",
  );
  enter("");
  expect(onChange).toHaveBeenLastCalledWith(undefined);
  expect(screen.queryByRole("progressbar")).toBeNull();
});

it("says the real numbers above a full goal", () => {
  render(<Stateful start={500} />);
  const bar = screen.getByRole("progressbar");
  expect(bar).toHaveAttribute("aria-valuetext", "800 von 500 Wörtern (160 %)");
  expect(bar).toHaveAttribute("aria-valuenow", "500");
});

it("does not call a goal reached one word too early", () => {
  render(<Stateful start={1000} words={999} />);
  expect(screen.getByRole("progressbar")).toHaveAttribute(
    "aria-valuetext",
    "999 von 1.000 Wörtern (99 %)",
  );
});

it.each(["0", "-5", "1.5", "1000001"])("keeps the goal while the field says %s", (value) => {
  onChange.mockClear();
  render(<Stateful start={2000} />);
  enter(value);
  expect(field()).toHaveAttribute("aria-invalid", "true");
  expect(screen.getByText(/ganze Zahl von 1 bis 1\.000\.000/)).toBeInTheDocument();
  expect(onChange).not.toHaveBeenCalled();
});

it("shows the goal that an undo brings back", () => {
  render(<Stateful start={2000} />);
  enter("300");
  fireEvent.click(screen.getByRole("button", { name: "undo" }));
  expect(field()).toHaveValue(2000);
});

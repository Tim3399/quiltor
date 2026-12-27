import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TestProviders } from "./TextWorkspace.testSupport";
import { WordGoal } from "./WordGoal";

beforeEach(() => {
  localStorage.clear();
  onChange.mockClear();
});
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

const field = () => screen.getByRole("textbox", { name: "Ziel" });
const type = (value: string) => fireEvent.change(field(), { target: { value } });
const enter = (value: string) => {
  type(value);
  fireEvent.blur(field());
};

it("sets a goal and takes it away again with an empty field", () => {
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

it("moves nothing under the pointer before the click is there, and is taken over by then", () => {
  const seen = vi.fn();
  render(<Stateful start={2000} />);
  const button = screen.getByRole("button", { name: "undo" });
  button.addEventListener("click", () => seen(onChange.mock.calls.length));
  type("");
  fireEvent.mouseDown(button);
  fireEvent.blur(field());
  expect(screen.getByRole("progressbar")).toBeInTheDocument();
  fireEvent.mouseUp(button);
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(onChange).toHaveBeenLastCalledWith(undefined);
  expect(seen).toHaveBeenCalledWith(1);
});

it.each(["dragStart", "dragEnd", "pointerCancel", "contextMenu"] as const)(
  "takes the entry over when the press ends as %s, and the next one at once",
  (end) => {
    vi.useFakeTimers();
    try {
      render(<Stateful start={2000} />);
      const button = screen.getByRole("button", { name: "undo" });
      type("");
      fireEvent.mouseDown(button);
      fireEvent.blur(field());
      fireEvent[end](button);
      // A drag must find the page as it was when it began.
      expect(onChange).not.toHaveBeenCalled();
      // Long before the second after which every press is over.
      act(() => vi.advanceTimersByTime(1));
      expect(onChange).toHaveBeenLastCalledWith(undefined);
      type("300");
      fireEvent.blur(field());
      expect(onChange).toHaveBeenLastCalledWith(300);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("takes the entry over when the window goes, and at the latest after a second", () => {
  vi.useFakeTimers();
  try {
    render(<Stateful start={2000} />);
    const press = (value: string) => {
      type(value);
      fireEvent.mouseDown(screen.getByRole("button", { name: "undo" }));
      fireEvent.blur(field());
    };
    press("300");
    fireEvent(window, new Event("pagehide"));
    expect(onChange).toHaveBeenLastCalledWith(300);
    press("400");
    fireEvent(window, new Event("blur"));
    act(() => vi.advanceTimersByTime(0));
    expect(onChange).toHaveBeenLastCalledWith(400);
    press("500");
    act(() => vi.advanceTimersByTime(999));
    expect(onChange).toHaveBeenLastCalledWith(400);
    act(() => vi.advanceTimersByTime(1));
    expect(onChange).toHaveBeenLastCalledWith(500);
  } finally {
    vi.useRealTimers();
  }
});

it("takes the entry over at once with Tab, whatever became of a press", () => {
  render(<Stateful start={2000} />);
  fireEvent.mouseDown(field());
  type("300");
  fireEvent.keyDown(field(), { key: "Tab" });
  fireEvent.blur(field());
  expect(onChange).toHaveBeenLastCalledWith(300);
});

it("takes the entry over after a press that became no click", async () => {
  render(<Stateful start={2000} />);
  type("");
  fireEvent.mouseDown(screen.getByRole("button", { name: "undo" }));
  fireEvent.blur(field());
  fireEvent.mouseUp(document.body);
  await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(undefined));
});

it("says a goal of one word in the singular", () => {
  render(<Stateful start={1} words={3} />);
  expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuetext", "3 von 1 Wort (300 %)");
});

it("does not call a goal reached one word too early", () => {
  render(<Stateful start={1000} words={999} />);
  expect(screen.getByRole("progressbar")).toHaveAttribute(
    "aria-valuetext",
    "999 von 1.000 Wörtern (99 %)",
  );
});

it.each([
  ["de", "80.000"],
  ["de", "80 000"],
  ["de", "80\u00a0000"],
  ["en", "80,000"],
  ["en", "80000"],
])("reads a goal as it is written in the language %s: %s", (locale, written) => {
  localStorage.setItem("quiltor-interface-language", locale);
  render(<Stateful />);
  enter(written);
  expect(onChange).toHaveBeenCalledExactlyOnceWith(80_000);
  expect(field()).toHaveValue("80000");
});

it.each(["0", "-5", "1.5", "80,000", "1.0000", "1000001", "viel"])(
  "keeps the goal when the field is left with %s, and says why",
  (value) => {
    render(<Stateful start={2000} />);
    enter(value);
    expect(field()).toHaveAttribute("aria-invalid", "true");
    expect(field()).toHaveValue(value);
    expect(screen.getByText(/ganze Zahl von 1 bis 1\.000\.000/)).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  },
);

it("sets nothing while a value is being typed", () => {
  render(<Stateful start={2000} />);
  for (const typed of ["", "1", "1.", "1.5", "15", "1500"]) type(typed);
  expect(onChange).not.toHaveBeenCalled();
  expect(field()).not.toHaveAttribute("aria-invalid", "true");
  fireEvent.keyDown(field(), { key: "Enter" });
  expect(onChange).toHaveBeenCalledExactlyOnceWith(1500);
});

it("takes the entry over when the field goes away with its dialog", () => {
  const view = render(<Stateful start={2000} />);
  type("300");
  view.unmount();
  expect(onChange).toHaveBeenCalledExactlyOnceWith(300);
});

it("shows the goal that an undo brings back", () => {
  render(<Stateful start={2000} />);
  enter("300");
  fireEvent.click(screen.getByRole("button", { name: "undo" }));
  expect(field()).toHaveValue("2000");
});

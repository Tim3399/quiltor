import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Manuscript } from "./model";
import { TestProviders } from "./TextWorkspace.testSupport";
import { WritingGoalsDialog } from "./WritingGoalsDialog";

afterEach(cleanup);

const manuscript: Manuscript = {
  chapters: [
    { id: "c1", title: "Eins", body: "eins zwei drei", note: "" },
    { id: "c2", title: "Zwei", body: "vier fünf", note: "", inBook: false },
  ],
  writingGoal: { wordTarget: 10, dailyWords: 500 },
};

function open(value: Manuscript = manuscript) {
  const onUpdate = vi.fn<(next: (latest: Manuscript) => Manuscript) => void>();
  render(
    <TestProviders>
      <WritingGoalsDialog
        manuscript={value}
        today="2026-03-29"
        onUpdate={onUpdate}
        onClose={vi.fn()}
      />
    </TestProviders>,
  );
  const enter = (input: string) =>
    fireEvent.change(screen.getByRole("spinbutton", { name: "Wortziel des Buches" }), {
      target: { value: input },
    });
  return { enter, onUpdate, change: () => onUpdate.mock.lastCall![0] };
}

it("does not count the chapters that are set aside", () => {
  open();
  expect(screen.getByRole("progressbar", { name: "Fortschritt des Buches" })).toHaveAttribute(
    "aria-valuetext",
    "3 von 10 Wörtern (30 %)",
  );
});

it("changes the goal of the text as it is then, and leaves the other goals", () => {
  const { enter, change } = open();
  enter("80000");
  const latest = { ...manuscript, chapters: [] };
  expect(change()(latest)).toEqual({
    chapters: [],
    writingGoal: { wordTarget: 80_000, dailyWords: 500 },
  });
  enter("");
  expect(change()(latest).writingGoal).toEqual({ dailyWords: 500 });
});

it("sets what was written today against the goal of a day", () => {
  open({ ...manuscript, writingDays: { "2026-03-28": 400, "2026-03-29": 50 } });
  expect(screen.getByRole("progressbar", { name: "Heute geschrieben" })).toHaveAttribute(
    "aria-valuetext",
    "50 von 500 Wörtern (10 %)",
  );
});

it("changes the goal of a day alone", () => {
  const { change } = open();
  fireEvent.change(screen.getByRole("spinbutton", { name: "Wörter pro Tag" }), {
    target: { value: "750" },
  });
  expect(change()(manuscript).writingGoal).toEqual({ wordTarget: 10, dailyWords: 750 });
});

describe("the due date", () => {
  const due = (dueDate: string | undefined, wordTarget?: number) =>
    open({
      ...manuscript,
      writingGoal: { ...(wordTarget && { wordTarget }), ...(dueDate && { dueDate }) },
    });

  it.each([
    ["2026-03-31", 33, "Noch 3 Tage, heute mitgezählt. Nötig sind 10 Wörter pro Tag."],
    ["2026-03-29", 33, "Heute ist der letzte Tag. Nötig sind heute 30 Wörter."],
    ["2026-03-28", 33, "Der Tag ist vorbei. Bis zum Wortziel des Buches fehlen noch 30 Wörter."],
    ["2026-03-28", 3, "Das Wortziel des Buches ist erreicht."],
    ["2026-03-31", undefined, /^Setze ein Wortziel des Buches/],
  ])("has a text of its own: %s, %s", (dueDate, wordTarget, text) => {
    due(dueDate, wordTarget);
    expect(screen.getByRole("status")).toHaveTextContent(text);
  });

  it("says nothing without a date", () => {
    due(undefined, 33);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("is set, taken away, and kept while a date is half typed", () => {
    const { change, onUpdate } = due("2026-03-31");
    const field = screen.getByLabelText<HTMLInputElement>("Fertig bis");
    fireEvent.change(field, { target: { value: "2026-05-01" } });
    expect(change()(manuscript).writingGoal?.dueDate).toBe("2026-05-01");
    onUpdate.mockClear();
    // jsdom knows no half typed date, only the empty value the browser then reports.
    Object.defineProperty(field, "validity", { configurable: true, value: { badInput: true } });
    fireEvent.change(field, { target: { value: "" } });
    expect(onUpdate).not.toHaveBeenCalled();
    Object.defineProperty(field, "validity", { configurable: true, value: { badInput: false } });
    fireEvent.change(field, { target: { value: "2026-05-02" } });
    fireEvent.change(field, { target: { value: "" } });
    expect(change()(manuscript).writingGoal).not.toHaveProperty("dueDate");
  });
});

it("leaves no empty goal behind", () => {
  const { enter, change } = open({ ...manuscript, writingGoal: { wordTarget: 10 } });
  enter("");
  expect(change()({ ...manuscript, writingGoal: { wordTarget: 10 } })).not.toHaveProperty(
    "writingGoal",
  );
});

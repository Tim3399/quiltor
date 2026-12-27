import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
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
  return { enter, change: () => onUpdate.mock.lastCall![0] };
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

it("leaves no empty goal behind", () => {
  const { enter, change } = open({ ...manuscript, writingGoal: { wordTarget: 10 } });
  enter("");
  expect(change()({ ...manuscript, writingGoal: { wordTarget: 10 } })).not.toHaveProperty(
    "writingGoal",
  );
});

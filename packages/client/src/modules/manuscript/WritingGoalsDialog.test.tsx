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

function open(value: Manuscript = manuscript, focus?: "gardenMinimum") {
  const onUpdate = vi.fn<(next: (latest: Manuscript) => Manuscript) => void>();
  render(
    <TestProviders>
      <WritingGoalsDialog
        manuscript={value}
        today="2026-03-29"
        focus={focus}
        onUpdate={onUpdate}
        onClose={vi.fn()}
      />
    </TestProviders>,
  );
  const enter = (input: string, name = "Wortziel des Buches") => {
    const field = screen.getByRole("textbox", { name });
    fireEvent.change(field, { target: { value: input } });
    fireEvent.blur(field);
  };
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
  const { change, enter } = open();
  enter("1.000", "Wörter pro Tag");
  expect(change()(manuscript).writingGoal).toEqual({ wordTarget: 10, dailyWords: 1000 });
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
    [
      "2026-03-28",
      33,
      "Der Abgabetag ist vorbei. Bis zum Wortziel des Buches fehlen noch 30 Wörter.",
    ],
    ["2026-03-31", 4, "Noch 3 Tage, heute mitgezählt. Nötig ist 1 Wort pro Tag."],
    ["2026-03-29", 4, "Heute ist der letzte Tag. Nötig ist heute 1 Wort."],
    ["2026-03-28", 4, "Der Abgabetag ist vorbei. Bis zum Wortziel des Buches fehlt noch 1 Wort."],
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

  const field = () => screen.getByLabelText<HTMLInputElement>("Fertig bis");
  // jsdom knows no half typed date, only the empty value the browser then reports.
  const halfTyped = (badInput: boolean) =>
    Object.defineProperty(field(), "validity", { configurable: true, value: { badInput } });

  it.each([
    ["the field is left", () => fireEvent.blur(field())],
    ["Enter is pressed", () => fireEvent.keyDown(field(), { key: "Enter" })],
    ["the dialog is closed", cleanup],
  ])("is taken over when %s, not with every digit of the year", (_name, leave) => {
    const { change, onUpdate } = due("2026-03-31", 33);
    const said = screen.getByRole("status").textContent;
    for (const year of ["0002", "0020", "0202", "2027"]) {
      fireEvent.change(field(), { target: { value: `${year}-05-01` } });
      expect(onUpdate).not.toHaveBeenCalled();
      expect(screen.getByRole("status")).toHaveTextContent(said as string);
    }
    leave();
    expect(onUpdate).toHaveBeenCalledOnce();
    expect(change()(manuscript).writingGoal?.dueDate).toBe("2027-05-01");
  });

  it.each([
    ["the field is left", () => fireEvent.blur(field())],
    ["the dialog is closed", cleanup],
  ])("stays while it is half typed and goes with its last part, when %s", (_name, leave) => {
    const { change, onUpdate } = due("2026-03-31");
    halfTyped(true);
    fireEvent.change(field(), { target: { value: "" } });
    fireEvent.blur(field());
    expect(onUpdate).not.toHaveBeenCalled();
    expect(field()).toBeInvalid();
    expect(screen.getByText("Das Datum ist nicht vollständig.")).toBeVisible();
    // The other parts go without an event: the value was empty before.
    halfTyped(false);
    leave();
    expect(change()(manuscript).writingGoal).not.toHaveProperty("dueDate");
  });

  it("stays when the dialog is closed over a half typed one", () => {
    const { onUpdate } = due("2026-03-31");
    halfTyped(true);
    fireEvent.change(field(), { target: { value: "" } });
    cleanup();
    expect(onUpdate).not.toHaveBeenCalled();
  });
});

it("leaves no empty goal behind", () => {
  const { enter, change } = open({ ...manuscript, writingGoal: { wordTarget: 10 } });
  enter("");
  expect(change()({ ...manuscript, writingGoal: { wordTarget: 10 } })).not.toHaveProperty(
    "writingGoal",
  );
});

describe("the minimum of the garden", () => {
  const NAME = "Tagesminimum für den Garten";
  const field = () => screen.getByRole("textbox", { name: NAME });

  it("stands at 100, and takes a new one from today on", () => {
    const { change, enter } = open();
    expect(field()).toHaveValue("100");
    enter("1.000", NAME);
    expect(change()(manuscript)).toEqual({
      ...manuscript,
      writingGarden: { minimums: [{ from: "2026-03-29", words: 1000 }] },
    });
  });

  it.each(["", "0", "100001", "viele"])("refuses %j with a reason", (input) => {
    const { enter, onUpdate } = open();
    enter(input, NAME);
    expect(onUpdate).not.toHaveBeenCalled();
    expect(field()).toBeInvalid();
    expect(field()).toHaveAccessibleDescription("Bitte gib eine ganze Zahl von 1 bis 100.000 ein.");
  });

  it("has the focus when the author came for it, and only then", () => {
    open(manuscript, "gardenMinimum");
    expect(field()).toHaveFocus();
    cleanup();
    open();
    expect(field()).not.toHaveFocus();
  });
});

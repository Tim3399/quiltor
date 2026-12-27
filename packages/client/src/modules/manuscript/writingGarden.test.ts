import { afterEach, describe, expect, it } from "vitest";
import fixture from "../../../../../contracts/fixtures/writing-garden.v1.json";
import { calendarDay } from "../../shared/calendarDay";
import { countedDays, DEFAULT_GARDEN_MINIMUM } from "./gardenDays";
import type { Chapter, Manuscript, WritingGarden } from "./model";
import { withWordsWritten } from "./writingDays";
import { gardenMinimum, gardenOf, withGardenMinimum } from "./writingGarden";

const TODAY = "2026-01-10";
const book = (writingDays: Record<string, number>, writingGarden?: WritingGarden): Manuscript => ({
  chapters: [],
  writingDays,
  ...(writingGarden && { writingGarden }),
});
const counted = (manuscript: Manuscript) => [...countedDays(manuscript)].sort();
const chapter = (words: number): Chapter => ({
  id: "c1",
  title: "",
  body: "wort ".repeat(words),
  note: "",
});
/** The author writes so many words, or removes them. */
const write = (manuscript: Manuscript, words: number, day = TODAY) =>
  withWordsWritten(manuscript, chapter(1000), chapter(1000 + words), day);
const dayAfter = (first: string, days: number) =>
  new Date(Date.parse(first) + days * 86_400_000).toISOString().slice(0, 10);

describe("the days that count", () => {
  it("has the minimum of the server", () => {
    expect(DEFAULT_GARDEN_MINIMUM).toBe(fixture.defaultMinimum);
  });

  it.each(fixture.vectors)("$name", ({ writingDays, writingGarden, counted: expected }) => {
    // One type for all vectors: each names only what it needs.
    const days = Object.fromEntries(Object.entries(writingDays));
    expect(counted(book(days, writingGarden))).toEqual(expected);
  });
});

describe("a day that has counted stays", () => {
  it("when its words are deleted again, also after more is written", () => {
    let manuscript = write(book({}), 120);
    expect(manuscript.writingGarden).toBeUndefined();
    manuscript = write(manuscript, -60);
    expect(manuscript.writingDays).toEqual({ [TODAY]: 60 });
    expect(manuscript.writingGarden).toEqual({ keptDays: [TODAY] });
    manuscript = write(write(manuscript, 80), -100);
    expect(manuscript.writingGarden).toEqual({ keptDays: [TODAY] });
    expect(gardenOf(manuscript, TODAY)).toMatchObject({ grown: 1, grewToday: true });
  });

  it("but not a day that never reached the minimum", () => {
    expect(write(write(book({}), 99), -50).writingGarden).toBeUndefined();
  });

  it("when it falls out behind the 4,000 days of writing", () => {
    const first = "2010-01-01";
    const days = Object.fromEntries(
      Array.from({ length: 4_000 }, (_, at) => [dayAfter(first, at), 0]),
    );
    const next = write(book({ ...days, [first]: 100 }), 5, "2026-03-01");
    expect(next.writingDays).not.toHaveProperty(first);
    expect(next.writingGarden).toEqual({ keptDays: [first] });
    expect(write(book(days), 5, "2026-03-01").writingGarden).toBeUndefined();
  });
});

describe("the kept days", () => {
  it("are at most 4,000, and the oldest goes first", () => {
    const keptDays = Array.from({ length: 4_000 }, (_, at) => dayAfter("2010-01-01", at));
    const next = write(book({ [TODAY]: 100 }, { keptDays }), -50).writingGarden?.keptDays;
    // Both validators refuse one more, and the manuscript could not be saved.
    expect(next).toEqual([...keptDays.slice(1), TODAY]);
  });
});

describe("the minimum", () => {
  it("is 100 until the author sets another", () => {
    expect(gardenMinimum(book({}))).toBe(100);
    const same = book({});
    expect(withGardenMinimum(same, 100, TODAY)).toBe(same);
  });

  it("holds from today when it is raised, and today stays when it has counted", () => {
    const before = book({ "2026-01-08": 120, "2026-01-09": 60 });
    const raised = withGardenMinimum(before, 500, TODAY);
    expect(raised.writingGarden).toEqual({ minimums: [{ from: TODAY, words: 500 }] });
    expect(counted(raised)).toEqual(["2026-01-08"]);
    expect(counted(write(raised, 499))).toEqual(["2026-01-08"]);
    expect(counted(write(raised, 500))).toEqual(["2026-01-08", TODAY]);
    const grown = withGardenMinimum(write(before, 120), 500, TODAY);
    expect(grown.writingGarden?.keptDays).toEqual([TODAY]);
    expect(counted(grown)).toEqual(["2026-01-08", TODAY]);
  });

  it("holds from today when it is lowered, and adds no earlier day", () => {
    const lowered = withGardenMinimum(book({ "2026-01-09": 60, [TODAY]: 60 }), 50, TODAY);
    expect(counted(lowered)).toEqual([TODAY]);
  });

  it("changed twice on one day has one entry, and the day stays", () => {
    const twice = withGardenMinimum(
      withGardenMinimum(book({ [TODAY]: 60 }), 50, TODAY),
      500,
      TODAY,
    );
    expect(twice.writingGarden).toEqual({
      minimums: [{ from: TODAY, words: 500 }],
      keptDays: [TODAY],
    });
  });

  it("joins the two oldest of 200 entries to the smaller one", () => {
    const minimums = Array.from({ length: 200 }, (_, at) => ({
      from: dayAfter("2020-01-01", at),
      words: at === 0 ? 300 : 200 + (at % 2),
    }));
    const before = book({ "2020-01-01": 300, "2020-01-02": 201 }, { minimums });
    const next = withGardenMinimum(before, 7, TODAY);
    expect(next.writingGarden?.minimums).toHaveLength(200);
    expect(next.writingGarden?.minimums?.slice(0, 2)).toEqual([
      { from: "2020-01-01", words: 201 },
      { from: "2020-01-03", words: 200 },
    ]);
    expect(next.writingGarden?.minimums?.at(-1)).toEqual({ from: TODAY, words: 7 });
    expect(counted(next)).toEqual(counted(before));
  });
});

describe("a clock that goes back", () => {
  it("takes no day away when the minimum is raised", () => {
    const next = withGardenMinimum(book({ "2026-01-11": 120 }), 500, TODAY);
    expect(next.writingGarden).toEqual({
      minimums: [{ from: TODAY, words: 500 }],
      keptDays: ["2026-01-11"],
    });
    expect(counted(next)).toEqual(["2026-01-11"]);
  });

  it("keeps the minimums in their order, and says which was set last", () => {
    const garden = {
      minimums: [
        { from: "2026-01-02", words: 50 },
        { from: "2026-01-20", words: 300 },
      ],
    };
    const next = withGardenMinimum(book({ [TODAY]: 60 }, garden), 400, TODAY);
    expect(next.writingGarden?.minimums).toEqual([
      { from: "2026-01-02", words: 50 },
      { from: "2026-01-20", words: 400 },
    ]);
    expect(gardenMinimum(next)).toBe(400);
    expect(gardenOf(next, TODAY)).toMatchObject({ minimum: 50, grown: 1 });
  });

  it("leaves the garden awake when the last counted day is tomorrow", () => {
    expect(gardenOf(book({ "2026-01-11": 120 }), TODAY).resting).toBe(false);
  });
});

describe("the words left today", () => {
  const left = (manuscript: Manuscript) => gardenOf(manuscript, TODAY).wordsLeft;

  it("counts what was cut today, and is nothing once the day counts", () => {
    expect(left(book({ "2026-01-09": 500 }))).toBe(100);
    expect(left(book({ [TODAY]: -200 }))).toBe(300);
    expect(left(book({ [TODAY]: 99 }))).toBe(1);
    expect(left(book({ [TODAY]: 100 }))).toBe(0);
    expect(left(book({ [TODAY]: 40 }, { minimums: [{ from: TODAY, words: 50 }] }))).toBe(10);
    // Has counted, though most of it was cut again.
    expect(left(write(write(book({}), 120), -90))).toBe(0);
  });
});

describe("rest", () => {
  it("does not begin while something is written, also below the minimum or less than nothing", () => {
    const grown = { "2026-01-01": 100 };
    expect(gardenOf(book(grown), TODAY).resting).toBe(true);
    for (const words of [60, 0, -40])
      expect(gardenOf(book({ ...grown, "2026-01-08": words }), TODAY).resting).toBe(false);
    expect(gardenOf(book({ ...grown, "2026-01-07": 60 }), TODAY).resting).toBe(true);
  });

  it("begins on the third day after the last one written on", () => {
    const manuscript = book({ "2026-01-01": 100 });
    const resting = ["2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04"].map(
      (day) => gardenOf(manuscript, day).resting,
    );
    expect(resting).toEqual([false, false, false, true]);
  });

  it("ends with the first word, and also when more is cut than written", () => {
    const asleep = book({ "2026-01-01": 100 });
    expect(gardenOf(write(asleep, 1), TODAY)).toMatchObject({ resting: false, wordsLeft: 99 });
    const cut = write(write(asleep, -200), 150);
    expect(cut.writingDays?.[TODAY]).toBe(-50);
    expect(gardenOf(cut, TODAY)).toEqual({
      grown: 1,
      resting: false,
      minimum: 100,
      wordsLeft: 150,
      grewToday: false,
    });
  });

  it("is not said of a garden in which nothing has grown", () => {
    expect(gardenOf(book({ "2026-01-01": 5 }), TODAY)).toMatchObject({ grown: 0, resting: false });
  });
});

describe("the local day", () => {
  const zone = process.env.TZ;
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  // The clocks change to summer time on the last counted day or the one behind it.
  it.each([
    ["Europe/Berlin", "2026-03-28", "2026-03-30T21:59:59Z", "2026-03-30T22:00:00Z"],
    ["America/New_York", "2026-03-07", "2026-03-10T03:59:59Z", "2026-03-10T04:00:00Z"],
  ])("turns to rest at midnight in %s", (timeZone, last, before, after) => {
    process.env.TZ = timeZone;
    const manuscript = book({ [last]: 100 });
    expect(gardenOf(manuscript, calendarDay(new Date(before))).resting).toBe(false);
    expect(gardenOf(manuscript, calendarDay(new Date(after))).resting).toBe(true);
  });
});

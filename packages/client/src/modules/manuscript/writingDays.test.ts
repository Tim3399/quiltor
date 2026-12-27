import { describe, expect, it } from "vitest";
import type { Chapter, Manuscript } from "./model";
import { chapterWords } from "./wordCount";
import { withWordsWritten, wordsWrittenOn } from "./writingDays";

const DAY = "2026-03-29";
const chapter = (body: string, rest: Partial<Chapter> = {}): Chapter => ({
  id: "c1",
  title: "Eins",
  body,
  note: "",
  ...rest,
});
const book = (writingDays?: Record<string, number>): Manuscript => ({
  chapters: [],
  ...(writingDays ? { writingDays } : {}),
});
const write = (from: string, to: string, days?: Record<string, number>) =>
  withWordsWritten(book(days), chapter(from), chapter(to), DAY).writingDays;

describe("the words of a day", () => {
  it("adds what was written and takes off what was removed", () => {
    expect(write("eins", "eins zwei drei")).toEqual({ [DAY]: 2 });
    expect(write("eins zwei drei", "eins", { [DAY]: 5, "2026-03-28": 9 })).toEqual({
      [DAY]: 3,
      "2026-03-28": 9,
    });
  });

  it("notes the day at 0 while a word is being typed, and only once", () => {
    expect(write("ein", "eins")).toEqual({ [DAY]: 0 });
    const noted = book({ [DAY]: 0 });
    expect(withWordsWritten(noted, chapter("ein"), chapter("eins"), DAY)).toBe(noted);
  });

  it("goes below zero in the file and not on the screen", () => {
    const manuscript = withWordsWritten(book(), chapter("eins zwei"), chapter(""), DAY);
    expect(manuscript.writingDays).toEqual({ [DAY]: -2 });
    expect(wordsWrittenOn(manuscript, DAY)).toBe(0);
    expect(wordsWrittenOn(manuscript, "2026-03-30")).toBe(0);
  });

  it("does not count a chapter that is set aside", () => {
    const aside = { inBook: false };
    const before = book();
    expect(withWordsWritten(before, chapter("", aside), chapter("eins", aside), DAY)).toBe(before);
  });

  it("stays inside what the server takes", () => {
    expect(write("", "eins zwei", { [DAY]: 9_999_999 })).toEqual({ [DAY]: 10_000_000 });
    const first = Date.UTC(2010, 0, 1);
    const days = Object.fromEntries(
      Array.from({ length: 4_000 }, (_, step) => [
        new Date(first + step * 86_400_000).toISOString().slice(0, 10),
        1,
      ]),
    );
    const next = write("", "eins", days) ?? {};
    expect(Object.keys(next)).toHaveLength(4_000);
    expect(next).not.toHaveProperty("2010-01-01");
    expect(next).toMatchObject({ "2010-01-02": 1, [DAY]: 1 });
  });
});

it("counts each state of a chapter once", () => {
  let reads = 0;
  const watched = {
    get body() {
      reads += 1;
      return "eins zwei";
    },
  };
  expect(chapterWords(watched)).toBe(2);
  expect(chapterWords(watched)).toBe(2);
  expect(reads).toBe(1);
});

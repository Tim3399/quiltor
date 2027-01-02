import { describe, expect, it } from "vitest";
import { GRAPH_CONNECTION_HANDLES } from "./connectionModel";
import {
  type CourseCard,
  type CourseLine,
  type CoursePlan,
  courseOf,
  drawCourse,
  planLineCourses,
} from "./lineCourses";

const card = (id: string, x: number, y: number, below = 0): CourseCard => ({
  id,
  rect: { x, y, width: 200, height: 96 },
  below,
});
const line = (source: string, target: string, handles: Partial<CourseLine> = {}): CourseLine => ({
  id: source + target,
  source,
  target,
  ...handles,
});

/** The path of a line between its two cards at their full size. */
function path(plan: CoursePlan, { id, source, target }: CourseLine): string {
  const course = plan.courses.get(id);
  const from = plan.cards.get(source);
  const to = plan.cards.get(target);
  if (!course || !from || !to) throw new Error(`${id} has no course`);
  return drawCourse(
    course,
    { x: from.x + from.width, y: from.y + from.height / 2 },
    { x: to.x, y: to.y + to.height / 2 },
  );
}

/** The rows, apart from the one both cards stand in, that a path reaches. */
const reaches = (pathData: string) =>
  [...pathData.matchAll(/[MLQ ]?(-?[\d.]+) (-?[\d.]+)/gu)].map((match) => Number(match[2]));

const A = card("a", 0, 0);
const B = card("b", 720, 0);
const AB = line("a", "b");

describe("courses of lines round the cards (T-663)", () => {
  it("runs straight where nothing stands in the way", () => {
    expect(path(planLineCourses([A, B], [AB]), AB)).toBe("M200 48L720 48");
  });

  it("runs straight between two cards at one height off the lanes", () => {
    const [c, d] = [card("c", 10, 7), card("d", 730, 7)];
    expect(path(planLineCourses([c, d], [line("c", "d")]), line("c", "d"))).toBe("M210 55L730 55");
  });

  it("goes round a card, and round the guests below it", () => {
    const below = (guests: number) => {
      // The card on top touches the one in the middle, so the short way is below.
      const cards = [A, B, card("c", 336, 0, guests), card("top", 336, -96)];
      return Math.max(...reaches(path(planLineCourses(cards, [AB]), AB)));
    };
    expect(below(0)).toBeGreaterThan(96);
    expect(below(0)).toBeLessThan(96 + 22 + 14);
    expect(below(22)).toBeGreaterThanOrEqual(96 + 22 + 14);
  });

  it("gives two lines with the same way a lane each while there is room", () => {
    const second = { ...AB, id: "second" };
    const cards = [A, B, card("c", 336, 0), card("top", 336, -96)];
    const plan = planLineCourses(cards, [AB, second]);
    const lowest = [AB, second].map((each) => Math.max(...reaches(path(plan, each))));
    expect(lowest[0]).toBeGreaterThan(96);
    expect(lowest[1]).toBeGreaterThan(96);
    expect(lowest[0]).not.toBe(lowest[1]);
  });

  it("finds the same courses for the same board, in whatever order the cards come", () => {
    const cards = [A, B, card("c", 336, 0), card("d", 336, 240)];
    const lines = [AB, line("a", "d"), line("d", "b"), line("c", "d")];
    const first = planLineCourses(cards, lines).courses;
    expect(planLineCourses([...cards].reverse(), lines).courses).toEqual(first);
  });

  it("keeps every course a moved card has nothing to do with", () => {
    const far = ["p", "q", "r", "s"].map((id, index) => card(id, index * 336, 1200));
    const lines = [
      AB,
      ...far.flatMap(({ id }) => far.flatMap((to) => (to.id === id ? [] : [line(id, to.id)]))),
      line("a", "c"),
      line("c", "b"),
    ];
    const before = planLineCourses([A, B, card("c", 336, 480), ...far], lines);
    const after = planLineCourses([A, B, card("c", 384, 480), ...far], lines, before);
    for (const id of ["ab", "pq", "qp", "sr"]) {
      expect(after.courses.get(id), id).toBe(before.courses.get(id));
    }
    expect(after.courses.get("ac")).not.toBe(before.courses.get("ac"));
  });

  it("sends a line round a card put in its way, and straight again once it is gone", () => {
    const aside = card("c", 336, 480);
    const others = [line("p", "q"), line("q", "r"), line("r", "s"), line("s", "p")];
    const rest = ["p", "q", "r", "s"].map((id, index) => card(id, index * 336, 1200));
    const lines = [AB, ...others];
    const free = planLineCourses([A, B, aside, ...rest], lines);
    const blocked = planLineCourses([A, B, card("c", 336, 0), ...rest], lines, free);
    expect(path(blocked, AB)).not.toBe(path(free, AB));
    expect(path(planLineCourses([A, B, aside, ...rest], lines, blocked), AB)).toBe(path(free, AB));
    expect(path(planLineCourses([A, B, ...rest], lines, blocked), AB)).toBe(path(free, AB));
  });

  it("holds a course only for the cards and handles it was found for", () => {
    const plan = planLineCourses([A, B], [AB]);
    expect(courseOf(plan, AB, { x: 0, y: 0 }, { x: 720, y: 0 })).toBe(plan.courses.get("ab"));
    expect(courseOf(plan, AB, { x: 48, y: 0 }, { x: 720, y: 0 })).toBeUndefined();
    expect(courseOf(plan, AB, { x: 0, y: 0 }, { x: 720, y: 48 })).toBeUndefined();
    const turned = { ...AB, sourceHandle: GRAPH_CONNECTION_HANDLES.neutralTop };
    expect(courseOf(plan, turned, { x: 0, y: 0 }, { x: 720, y: 0 })).toBeUndefined();
    const reversed = { ...AB, source: "b", target: "a" };
    expect(courseOf(plan, reversed, { x: 720, y: 0 }, { x: 0, y: 0 })).toBeUndefined();
  });

  it("takes the ends along when a card is drawn in another size", () => {
    const course = planLineCourses([A, B], [AB]).courses.get("ab");
    // The overview's marker: 32 by 32 in the card's upper left corner.
    const drawn = course && drawCourse(course, { x: 32, y: 16 }, { x: 720, y: 16 });
    expect(drawn?.startsWith("M32 16L")).toBe(true);
    expect(drawn?.endsWith("L720 16")).toBe(true);
    expect(reaches(drawn ?? "")).toContain(48);
  });

  it("leaves out lines without two cards, and a board too wide or with no cards at all", () => {
    expect(planLineCourses([A, B], [line("a", "x"), line("a", "a")]).courses.size).toBe(0);
    expect(planLineCourses([], [AB]).courses.size).toBe(0);
    expect(planLineCourses([A, card("b", 9e6, 9e6)], [AB]).courses.size).toBe(0);
    expect(planLineCourses([A, card("b", Number.NaN, 0)], [AB]).courses.size).toBe(0);
  });
});

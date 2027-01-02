import { describe, expect, it } from "vitest";
import { type BoardCard, type BoardLine, planBoard } from "./boardPlan";

const card = (id: string, x: number, y: number, extra: Partial<BoardCard> = {}): BoardCard => ({
  id,
  rect: { x, y, width: 200, height: 96 },
  ...extra,
});
const line = (source: string, target: string, width = 60): BoardLine => ({
  id: source + target,
  source,
  target,
  ...(width ? { label: { width, height: 24 } } : {}),
});

const CARDS = [card("a", 0, 0), card("b", 720, 0), card("d", 0, 480), card("e", 720, 480)];
const LINES = [line("a", "b"), line("d", "e")];

describe("the plan of a board's lines and labels (T-663)", () => {
  const before = planBoard(CARDS, LINES);
  const at = before.labels.get("ab")?.at ?? { x: 0, y: 0 };

  it("places every label on its line, and none for a line without one", () => {
    expect(before.labels.get("ab")).toMatchObject({ at: { y: 48 }, collides: false });
    expect([...planBoard(CARDS, [line("a", "b", 0)]).labels]).toEqual([]);
    expect([...planBoard(CARDS, LINES, undefined, { labelled: false }).labels]).toEqual([]);
  });

  it("leaves a label where it was while nothing came near", () => {
    const after = planBoard([...CARDS, card("c", 336, 960)], LINES, before);
    for (const id of ["ab", "de"]) expect(after.labels.get(id)).toBe(before.labels.get(id));
  });

  it("places the label of a line with a new course again, and only that one", () => {
    const after = planBoard([...CARDS, card("c", 336, 0)], LINES, before);
    expect(after.labels.get("ab")?.at).not.toEqual(at);
    expect(after.labels.get("de")).toBe(before.labels.get("de"));
  });

  it("moves a label that the area for its clicks would share with a card", () => {
    // Drawn larger than its full size, so that it reaches the label and not the line's lane.
    const near = card("c", at.x - 20, 120, { drawn: { width: 40, height: 96 } });
    const high = { ...near, rect: { ...near.rect, width: 40, y: 64 } };
    expect(planBoard([...CARDS, near], LINES, before).labels.get("ab")?.at).toEqual(at);
    const after = planBoard([...CARDS, high], LINES, before);
    expect(after.labels.get("ab")?.at).not.toEqual(at);
  });

  it("keeps a label off a card that is drawn larger than its full size", () => {
    const wide = CARDS.map((each) =>
      each.id === "a" ? { ...each, drawn: { width: at.x, height: 96 } } : each,
    );
    const label = planBoard(wide, LINES, before).labels.get("ab");
    expect((label?.at.x ?? 0) - 30).toBeGreaterThanOrEqual(at.x);
  });

  it("moves a label a new line came to run under", () => {
    const upright = [card("f", at.x - 212, -288), card("g", at.x + 44, 192)];
    const after = planBoard([...CARDS, ...upright], [...LINES, line("f", "g", 0)], before);
    expect(after.courses.get("ab")).toBe(before.courses.get("ab"));
    expect(after.labels.get("ab")?.at).not.toEqual(at);
  });

  it("places a label again that has another size", () => {
    const after = planBoard(CARDS, [line("a", "b", 180), LINES[1] ?? line("d", "e")], before);
    expect(after.labels.get("ab")?.size.width).toBe(180);
  });
});

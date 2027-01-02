import { describe, expect, it } from "vitest";
import { type ArrangeCard, type ArrangeLine, arrangeCards } from "./arrangeCards";

const card = (id: string, x: number, y: number, extra: Partial<ArrangeCard> = {}): ArrangeCard => ({
  id,
  rect: { x, y, width: 200, height: 96 },
  ...extra,
});
const line = (source: string, target: string, label = 0): ArrangeLine => ({
  id: source + target,
  source,
  target,
  directed: true,
  ...(label ? { label: { width: label, height: 24 } } : {}),
});
const again = (cards: readonly ArrangeCard[], lines: readonly ArrangeLine[]) => {
  const first = arrangeCards({ cards, lines });
  const moved = cards.map((each) => ({
    ...each,
    rect: { ...each.rect, ...first.places.get(each.id) },
  }));
  return { first, second: arrangeCards({ cards: moved, lines }) };
};

describe("arranging with room for lines and labels (T-663)", () => {
  it("only snaps cards to the grid where nothing is in the way", () => {
    const { places } = arrangeCards({
      cards: [card("a", 10, 5), card("b", 470, 20)],
      lines: [line("a", "b", 60)],
    });
    expect([...places.values()]).toEqual([
      { x: 0, y: 0 },
      { x: 480, y: 0 },
    ]);
  });

  it("moves everything right of a label on that does not fit, and then lets it be", () => {
    const cards = [card("a", 0, 0), card("b", 240, 0), card("c", 720, 480)];
    const { first, second } = again(cards, [line("a", "b", 180)]);
    expect(first.places.get("a")).toEqual({ x: 0, y: 0 });
    const room = (first.places.get("b")?.x ?? 0) - 240;
    expect(room).toBeGreaterThan(0);
    expect(first.places.get("c")).toEqual({ x: 720 + room, y: 480 });
    expect(first.plan.labels.get("ab")?.collides).toBe(false);
    expect(second.places).toEqual(first.places);
  });

  describe("with more lines between two columns than there are lanes", () => {
    const ids = Array.from({ length: 12 }, (_, index) => index);
    const cards = ids.flatMap((index) => [
      card(`a${index}`, 0, index * 144),
      card(`b${index}`, 288, index * 144),
    ]);
    // Every line starts and ends in the gap, and has to cross most of the others in it.
    const lines = ids.map((index) => line(`a${index}`, `b${11 - index}`));

    it("opens the gap by whole grid cells, and then lets it be", () => {
      const { first, second } = again(cards, lines);
      const column = first.places.get("b0")?.x ?? 0;
      expect(column).toBeGreaterThan(288);
      expect(column % 48).toBe(0);
      for (const index of ids) {
        expect(first.places.get(`a${index}`)).toEqual({ x: 0, y: index * 144 });
        expect(first.places.get(`b${index}`)).toEqual({ x: column, y: index * 144 });
      }
      expect(second.places).toEqual(first.places);
    });

    it("opens no gap that a pinned card would keep closed", () => {
      const pinned = cards.map((each) => (each.id === "b3" ? { ...each, pinned: true } : each));
      const { first, second } = again(pinned, lines);
      for (const each of pinned) expect(first.places.get(each.id)?.x, each.id).toBe(each.rect.x);
      expect(second.places).toEqual(first.places);
    });
  });

  // Moved on, "b" would lie on a card that stays and go back to its place: the gap never opened,
  // and "c" went further away with every press.
  it("moves nothing on for a gap that cards which stay keep closed", () => {
    const stays = { hidden: true };
    const cards = [
      ...[card("a", 0, 0), card("b", 240, 0), card("c", 1200, 0)],
      ...[card("h1", 528, -144, stays), card("h2", 528, 0, stays), card("h3", 528, 144, stays)],
      card("h4", 240, -144, stays),
    ];
    const { first, second } = again(cards, [line("a", "b", 180)]);
    expect(first.places.get("c")).toEqual({ x: 1200, y: 0 });
    expect(second.places).toEqual(first.places);
  });

  it("leaves a hidden card where it is, lays none on it, and runs lines over it", () => {
    const hidden = card("h", 260, 10, { hidden: true });
    const { places, plan } = arrangeCards({
      cards: [card("a", 0, 0), card("b", 720, 0), card("c", 250, 30), hidden],
      lines: [line("a", "b")],
    });
    expect(places.get("h")).toEqual({ x: 260, y: 10 });
    const c = places.get("c") ?? { x: 260, y: 10 };
    expect(Math.abs(c.x - 260) >= 240 || Math.abs(c.y - 10) >= 144).toBe(true);
    expect(plan.cards.has("h")).toBe(false);
  });
});

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { arrangeCards } from "./arrangeCards";
import { type BoardCard, type BoardLine, planBoard } from "./boardPlan";
import { type BoardPlanRequest, PLAN_PATIENCE_MS, useBoardPlan } from "./useBoardPlan";

/** Answers when the test says so. */
class FakeWorker {
  static made: FakeWorker[] = [];
  readonly asked: BoardPlanRequest[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  terminate = vi.fn();
  constructor() {
    FakeWorker.made.push(this);
  }
  postMessage(request: BoardPlanRequest) {
    this.asked.push(request);
  }
  answer() {
    const request = this.asked.at(-1);
    if (!request) throw new Error("Nothing was asked");
    const data =
      request.kind === "arrange" ? arrangeCards(request) : planBoard(request.cards, request.lines);
    act(() => this.onmessage?.({ data }));
  }
}

const card = (id: string, x: number, y: number): BoardCard => ({
  id,
  rect: { x, y, width: 200, height: 96 },
});

/** `count` pairs of cards below each other, a line between each pair, the first card at `x`. */
function board(count: number, x = 0) {
  const rows = Array.from({ length: count }, (_, row) => row);
  const cards = rows.flatMap((row) => [
    card(`a${row}`, row ? 0 : x, row * 144),
    card(`b${row}`, 480, row * 144),
  ]);
  const lines: BoardLine[] = rows.map((row) => ({
    id: `l${row}`,
    source: `a${row}`,
    target: `b${row}`,
  }));
  return { cards, lines };
}

const render = (first: ReturnType<typeof board>) =>
  renderHook(
    ({ cards, lines, held }: ReturnType<typeof board> & { held?: boolean }) =>
      useBoardPlan(cards, lines, held),
    { initialProps: first as ReturnType<typeof board> & { held?: boolean } },
  );

beforeEach(() => {
  vi.useFakeTimers();
  FakeWorker.made = [];
  vi.stubGlobal("Worker", FakeWorker);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the courses of a board in use (T-663)", () => {
  it("has those of a small board at once, without a worker", () => {
    const { result } = render(board(3));
    expect(result.current.waiting).toBe(false);
    expect(result.current.plan?.courses.size).toBe(3);
    expect(FakeWorker.made).toHaveLength(0);
  });

  it("has a worker find those of a large board and waits for them only so long", () => {
    const { result } = render(board(60));
    expect(result.current).toMatchObject({ plan: undefined, waiting: true });
    act(() => vi.advanceTimersByTime(PLAN_PATIENCE_MS));
    expect(result.current).toMatchObject({ plan: undefined, waiting: false });
    FakeWorker.made[0]?.answer();
    expect(result.current.plan?.courses.size).toBe(60);
  });

  it("keeps the courses it had until the new ones are there", () => {
    const { result, rerender } = render(board(60));
    const worker = FakeWorker.made[0];
    worker?.answer();
    const first = result.current.plan;
    rerender(board(60, 48));
    expect(result.current).toMatchObject({ plan: first, waiting: false });
    worker?.answer();
    expect(result.current.plan?.cards.get("a0")?.x).toBe(48);
  });

  it("asks only for the latest of the boards that came while the worker was busy", () => {
    const { result, rerender } = render(board(60));
    const worker = FakeWorker.made[0];
    rerender(board(60, 48));
    rerender(board(60, 96));
    expect(worker?.asked).toHaveLength(1);
    worker?.answer();
    expect(result.current.plan).toBeUndefined();
    expect(worker?.asked).toHaveLength(2);
    worker?.answer();
    expect(result.current.plan?.cards.get("a0")?.x).toBe(96);
  });

  it("asks for nothing while it is held or while nothing moved", () => {
    const { rerender } = render(board(60));
    const worker = FakeWorker.made[0];
    worker?.answer();
    rerender(board(60));
    rerender({ ...board(60, 48), held: true });
    rerender({ ...board(60, 96), held: true });
    expect(worker?.asked).toHaveLength(1);
    rerender(board(60, 96));
    expect(worker?.asked).toHaveLength(2);
    expect(worker?.asked[1]?.cards[0]?.rect.x).toBe(96);
  });

  it("stops its worker with the board", () => {
    const { unmount } = render(board(60));
    unmount();
    expect(FakeWorker.made[0]?.terminate).toHaveBeenCalledOnce();
  });

  it("does the work itself where a worker does not start", () => {
    const { result } = render(board(60));
    act(() => FakeWorker.made[0]?.onerror?.());
    expect(result.current.waiting).toBe(false);
    expect(result.current.plan?.courses.size).toBe(60);
  });

  describe("arranging", () => {
    const request = (count: number) => {
      const { cards, lines } = board(count, 30);
      return { cards, lines: lines.map((line) => ({ ...line, directed: true })) };
    };

    it("is done at once on a small board", () => {
      const done = vi.fn();
      render(board(3)).result.current.arrange(request(3), done);
      expect(done.mock.calls[0]?.[0].places.get("a0")).toEqual({ x: 48, y: 0 });
    });

    it("has a worker of its own on a large one, and only one at a time", () => {
      const { result } = render(board(60));
      const done = vi.fn();
      act(() => result.current.arrange(request(60), done));
      act(() => result.current.arrange(request(60), done));
      expect(FakeWorker.made).toHaveLength(2);
      expect(done).not.toHaveBeenCalled();
      FakeWorker.made[1]?.answer();
      expect(done).toHaveBeenCalledOnce();
      expect(FakeWorker.made[1]?.terminate).toHaveBeenCalledOnce();
      // The lines are there with the new places, before the planner has looked at them.
      expect(result.current.plan?.cards.get("a0")?.x).toBe(48);
    });

    it("goes by the lines it is asked about, not by those the board shows (F-663s1-3)", () => {
      const { result } = render({ ...board(60), lines: [] });
      const done = vi.fn();
      act(() => result.current.arrange(request(60), done));
      expect(done).not.toHaveBeenCalled();
      FakeWorker.made[0]?.answer();
      expect(done).toHaveBeenCalledOnce();
    });
  });
});

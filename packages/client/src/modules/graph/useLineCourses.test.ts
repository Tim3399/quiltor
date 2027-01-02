import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CourseCard, type CourseLine, planLineCourses } from "./lineCourses";
import type { LineCourseRequest } from "./lineCourses.worker";
import { COURSE_PATIENCE_MS, useLineCourses } from "./useLineCourses";

/** Answers when the test says so. */
class FakeWorker {
  static made: FakeWorker[] = [];
  readonly asked: LineCourseRequest[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  terminate = vi.fn();
  constructor() {
    FakeWorker.made.push(this);
  }
  postMessage(request: LineCourseRequest) {
    this.asked.push(request);
  }
  answer() {
    const request = this.asked.at(-1);
    if (!request) throw new Error("Nothing was asked");
    act(() => this.onmessage?.({ data: planLineCourses(request.cards, request.lines) }));
  }
}

const card = (id: string, x: number, y: number): CourseCard => ({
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
  const lines: CourseLine[] = rows.map((row) => ({
    id: `l${row}`,
    source: `a${row}`,
    target: `b${row}`,
  }));
  return { cards, lines };
}

const render = (first: ReturnType<typeof board>) =>
  renderHook(
    ({ cards, lines, held }: ReturnType<typeof board> & { held?: boolean }) =>
      useLineCourses(cards, lines, held),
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
    expect(result.current).toEqual({ plan: undefined, waiting: true });
    act(() => vi.advanceTimersByTime(COURSE_PATIENCE_MS));
    expect(result.current).toEqual({ plan: undefined, waiting: false });
    FakeWorker.made[0]?.answer();
    expect(result.current.plan?.courses.size).toBe(60);
  });

  it("keeps the courses it had until the new ones are there", () => {
    const { result, rerender } = render(board(60));
    const worker = FakeWorker.made[0];
    worker?.answer();
    const first = result.current.plan;
    rerender(board(60, 48));
    expect(result.current).toEqual({ plan: first, waiting: false });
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
});

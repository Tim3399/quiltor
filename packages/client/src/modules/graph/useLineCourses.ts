import { useEffect, useMemo, useRef, useState } from "react";
import { type CourseCard, type CourseLine, type CoursePlan, planLineCourses } from "./lineCourses";
import type { LineCourseRequest } from "./lineCourses.worker";

/** A board with at most this many lines is worked out in the page: it takes a few milliseconds. */
const LINES_IN_PAGE = 40;
/** How long a board that is opened may wait for its courses before it shows plain lines. */
export const COURSE_PATIENCE_MS = 500;

/** What the cards and lines look like to the courses: nothing else makes them be worked out. */
function boardKey(cards: readonly CourseCard[], lines: readonly CourseLine[]): string {
  return JSON.stringify([
    cards.map(({ id, rect, below }) => [id, rect.x, rect.y, rect.width, rect.height, below]),
    lines.map(({ id, source, target, sourceHandle, targetHandle }) => [
      id,
      source,
      target,
      sourceHandle,
      targetHandle,
    ]),
  ]);
}

type Board = { key: string; cards: readonly CourseCard[]; lines: readonly CourseLine[] };

/**
 * The courses of a board's lines round its cards (T-663), worked out without holding up the page.
 *
 * A small board has them at once. A larger one is worked out in a worker: after a change the
 * lines keep the courses they had where those still hold, and the new ones take their place when
 * they are ready. `waiting` is true only while an opened board has no courses yet and
 * COURSE_PATIENCE_MS are not over; after that its lines are drawn plain until they come.
 * `held` keeps everything as it is, for the time of a drag.
 *
 * `cards` are the cards at their full size, not as measured: that changes with the zoom.
 */
export function useLineCourses(
  cards: readonly CourseCard[],
  lines: readonly CourseLine[],
  held = false,
): { plan: CoursePlan | undefined; waiting: boolean } {
  const key = boardKey(cards, lines);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for the parts of both lists the courses read.
  const current = useMemo<Board>(() => ({ key, cards, lines }), [key]);
  const [board, setBoard] = useState(current);
  if (!held && board !== current) setBoard(current);
  const small = board.lines.length <= LINES_IN_PAGE;
  const own = useMemo(
    () => (small ? planLineCourses(board.cards, board.lines) : undefined),
    [board, small],
  );

  const [sent, setSent] = useState<CoursePlan>();
  const [impatient, setImpatient] = useState(false);
  const workerRef = useRef<{ worker: Worker; busy: boolean; next?: Board }>(null);
  useEffect(() => {
    if (small || typeof Worker === "undefined") return;
    const post = (to: Board) => {
      const slot = workerRef.current;
      if (!slot) return;
      slot.busy = true;
      slot.next = undefined;
      const request: LineCourseRequest = { cards: to.cards, lines: to.lines };
      slot.worker.postMessage(request);
    };
    if (!workerRef.current) {
      const worker = new Worker(new URL("./lineCourses.worker.ts", import.meta.url), {
        type: "module",
      });
      workerRef.current = { worker, busy: false };
      worker.onmessage = ({ data }: MessageEvent<CoursePlan>) => {
        const slot = workerRef.current;
        if (!slot) return;
        slot.busy = false;
        // A board that changed meanwhile: its courses come next, these are already old.
        if (slot.next) post(slot.next);
        else setSent(data);
      };
    }
    if (workerRef.current.busy) workerRef.current.next = board;
    else post(board);
  }, [board, small]);
  useEffect(
    () => () => {
      workerRef.current?.worker.terminate();
      workerRef.current = null;
    },
    [],
  );
  useEffect(() => {
    const timer = window.setTimeout(() => setImpatient(true), COURSE_PATIENCE_MS);
    return () => window.clearTimeout(timer);
  }, []);

  const plan = own ?? sent;
  return { plan, waiting: !plan && !impatient && typeof Worker !== "undefined" };
}

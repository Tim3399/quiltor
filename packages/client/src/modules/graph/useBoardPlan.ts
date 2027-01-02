import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Arrangement, type ArrangeRequest, arrangeCards } from "./arrangeCards";
import { type BoardCard, type BoardLine, type BoardPlan, planBoard } from "./boardPlan";

/** What boardPlan.worker.ts is asked. */
export type BoardPlanRequest =
  | { kind: "plan"; cards: readonly BoardCard[]; lines: readonly BoardLine[] }
  | ({ kind: "arrange" } & ArrangeRequest);

/** A board with at most this many lines is worked out in the page: it takes a few milliseconds. */
const LINES_IN_PAGE = 40;
/** Arranging tries many plans, so it leaves the page to itself from fewer lines on. */
const LINES_ARRANGED_IN_PAGE = 12;
/** How long a board that is opened may wait for its plan before it shows plain lines. */
export const PLAN_PATIENCE_MS = 500;

/** What the plan reads of cards and lines: nothing else makes it be worked out again. */
function boardKey(cards: readonly BoardCard[], lines: readonly BoardLine[]): string {
  return JSON.stringify([
    cards.map(({ id, rect, below, drawn }) => [
      id,
      rect.x,
      rect.y,
      rect.width,
      rect.height,
      below,
      drawn?.width,
      drawn?.height,
    ]),
    lines.map(({ id, source, target, sourceHandle, targetHandle, label }) => [
      id,
      source,
      target,
      sourceHandle,
      targetHandle,
      label?.width,
      label?.height,
    ]),
  ]);
}

const startWorker = () =>
  new Worker(new URL("./boardPlan.worker.ts", import.meta.url), { type: "module" });

type Board = { key: string; cards: readonly BoardCard[]; lines: readonly BoardLine[] };

export type BoardPlanner = {
  plan: BoardPlan | undefined;
  /** An opened board has no plan yet, and PLAN_PATIENCE_MS are not over. */
  waiting: boolean;
  /** Arranges cards without holding up the page; `done` is called at once on a small board. */
  arrange: (request: ArrangeRequest, done: (arrangement: Arrangement) => void) => void;
};

/**
 * The lines of a board round its cards and the places of their labels (T-663), worked out without
 * holding up the page.
 *
 * A small board has them at once. A larger one is worked out in a worker: after a change the plan
 * before stays until the new one is ready, and holds for every line whose cards stand where they
 * stood. `held` keeps everything as it is, for the time of a drag.
 *
 * `cards` are the cards at their full size: what is measured changes with the zoom.
 */
export function useBoardPlan(
  cards: readonly BoardCard[],
  lines: readonly BoardLine[],
  held = false,
): BoardPlanner {
  const key = useMemo(() => boardKey(cards, lines), [cards, lines]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` stands for the parts of both lists the plan reads.
  const current = useMemo<Board>(() => ({ key, cards, lines }), [key]);
  const [board, setBoard] = useState(current);
  if (!held && board !== current) setBoard(current);
  // A worker that does not start: then the page does the work itself.
  const [failed, setFailed] = useState(typeof Worker === "undefined");
  const inPage = failed || board.lines.length <= LINES_IN_PAGE;
  const own = useMemo(
    () => (inPage ? planBoard(board.cards, board.lines) : undefined),
    [board, inPage],
  );

  const [sent, setSent] = useState<BoardPlan>();
  const [impatient, setImpatient] = useState(false);
  const planner = useRef<{ worker: Worker; busy: boolean; next?: Board }>(null);
  useEffect(() => {
    if (inPage) return;
    const post = (to: Board) => {
      const slot = planner.current;
      if (!slot) return;
      slot.busy = true;
      slot.next = undefined;
      const request: BoardPlanRequest = { kind: "plan", cards: to.cards, lines: to.lines };
      slot.worker.postMessage(request);
    };
    if (!planner.current) {
      const worker = startWorker();
      planner.current = { worker, busy: false };
      worker.onmessage = ({ data }: MessageEvent<BoardPlan>) => {
        const slot = planner.current;
        if (!slot) return;
        slot.busy = false;
        // A board that changed meanwhile: its plan comes next, this one is already old.
        if (slot.next) post(slot.next);
        else setSent(data);
      };
      worker.onerror = () => setFailed(true);
    }
    if (planner.current.busy) planner.current.next = board;
    else post(board);
  }, [board, inPage]);

  // One of its own: the lines of a card that is moved meanwhile do not wait for the arranging.
  const arranger = useRef<Worker>(null);
  const arrange = useCallback<BoardPlanner["arrange"]>(
    (request, done) => {
      const here = () => done(arrangeCards(request));
      // By the lines of the request: a board that hides its relationships draws none (F-663s1-3).
      if (failed || request.lines.length <= LINES_ARRANGED_IN_PAGE) {
        here();
        return;
      }
      if (arranger.current) return;
      const worker = startWorker();
      arranger.current = worker;
      const end = () => {
        worker.terminate();
        arranger.current = null;
      };
      worker.onmessage = ({ data }: MessageEvent<Arrangement>) => {
        end();
        setSent(data.plan);
        done(data);
      };
      worker.onerror = () => {
        end();
        here();
      };
      worker.postMessage({ kind: "arrange", ...request } satisfies BoardPlanRequest);
    },
    [failed],
  );
  useEffect(
    () => () => {
      planner.current?.worker.terminate();
      planner.current = null;
      arranger.current?.terminate();
      arranger.current = null;
    },
    [],
  );
  useEffect(() => {
    const timer = window.setTimeout(() => setImpatient(true), PLAN_PATIENCE_MS);
    return () => window.clearTimeout(timer);
  }, []);

  const plan = own ?? sent;
  return { plan, waiting: !plan && !impatient, arrange };
}

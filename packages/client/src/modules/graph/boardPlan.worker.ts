import { type ArrangeRequest, arrangeCards } from "./arrangeCards";
import { type BoardCard, type BoardLine, type BoardPlan, planBoard } from "./boardPlan";

export type BoardPlanRequest =
  | { kind: "plan"; cards: readonly BoardCard[]; lines: readonly BoardLine[] }
  | ({ kind: "arrange" } & ArrangeRequest);

// Each board asks a worker of its own, so the plan before is always that of the same board.
let last: BoardPlan | undefined;
self.onmessage = ({ data }: MessageEvent<BoardPlanRequest>) => {
  if (data.kind === "arrange") {
    self.postMessage(arrangeCards(data));
    return;
  }
  last = planBoard(data.cards, data.lines, last);
  self.postMessage(last);
};

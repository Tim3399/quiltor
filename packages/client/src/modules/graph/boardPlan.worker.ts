import { arrangeCards } from "./arrangeCards";
import { type BoardPlan, planBoard } from "./boardPlan";
import type { BoardPlanRequest } from "./useBoardPlan";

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

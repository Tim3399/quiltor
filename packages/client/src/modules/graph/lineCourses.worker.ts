import { type CourseCard, type CourseLine, type CoursePlan, planLineCourses } from "./lineCourses";

/** A board to work out. */
export type LineCourseRequest = {
  cards: readonly CourseCard[];
  lines: readonly CourseLine[];
};

// Each board asks a worker of its own, so the plan before is always that of the same board.
let last: CoursePlan | undefined;
self.onmessage = ({ data }: MessageEvent<LineCourseRequest>) => {
  last = planLineCourses(data.cards, data.lines, last);
  self.postMessage(last);
};

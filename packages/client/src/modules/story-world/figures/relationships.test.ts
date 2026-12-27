import { expect, it } from "vitest";
import type { FigureEdge } from "../model";
import { relationshipConflicts } from "./relationships";

it("a relationship that is changed is in the way of others, never of itself", () => {
  const edges: FigureEdge[] = [{ id: "r1", from: "a", to: "b", label: "", directed: false }];
  const turned = { from: "b", to: "a", directed: false };
  expect(relationshipConflicts(edges, [], null, "r1", turned)).toBe(false);
  expect(relationshipConflicts(edges, [], null, "r2", turned)).toBe(true);
});

import type { FigureState } from "../story-world";
import type { AssistantProposal } from "./model";
import { proposalChanges } from "./proposalChanges";

/** `proposal` with the ticks of the author on the entries of its card whose place ends in one of
 * `keys`. */
export function ticked(
  world: FigureState,
  proposal: AssistantProposal,
  ...keys: string[]
): AssistantProposal {
  const replace = Object.fromEntries(
    proposalChanges(world, proposal, (key) => key)
      .filter((entry) => keys.some((key) => entry.place.endsWith(`:${key}`)))
      .map((entry) => [entry.place, entry.before as string]),
  );
  return { ...proposal, replace } as AssistantProposal;
}

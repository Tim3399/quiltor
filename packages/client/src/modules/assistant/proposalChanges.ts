import type { Translate } from "../../i18n";
import type { FigureState } from "../story-world";
import type { AssistantProposal } from "./model";
import { carryOut, type ProposalChange, referredId } from "./proposals";

/** The entries of a proposal's card against `state`: the walk accepting takes, with nothing
 * carried out. */
export function proposalChanges(
  state: FigureState,
  proposal: AssistantProposal,
  t: Translate,
  { names = new Map() }: { names?: Map<string, string> } = {},
): ProposalChange[] {
  const entries: ProposalChange[] = [];
  const context = { t, names, resolve: referredId, refer: () => {} };
  carryOut({ ...state }, proposal, context, (change) => {
    entries.push(change);
    return false;
  });
  return entries;
}

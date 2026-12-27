import type { MessageKey, Translate } from "../../i18n";
import type { FigureState } from "../story-world";
import type { AssistantProposal } from "./model";
import { carryOut, cut, type ProposalChange, proposalId } from "./proposals";

type World = {
  /** The names of what the answer makes (`proposedNames`). */
  names?: Map<string, string>;
};

const own = (value: string, prefix: "n" | "t" = "n") =>
  value.startsWith("new:") ? proposalId(value, prefix) : value;

/** The entries of a proposal's card against `state`: the walk accepting takes, with nothing
 * carried out. */
export function proposalChanges(
  state: FigureState,
  proposal: AssistantProposal,
  t: Translate,
  { names = new Map() }: World = {},
): ProposalChange[] {
  const entries: ProposalChange[] = [];
  carryOut({ ...state }, proposal, { t, names, resolve: own, refer: () => {} }, (change) => {
    entries.push(change);
    return false;
  });
  return entries;
}

/** The entries with a word where the AI's text is cut. */
export function cardChanges(
  entries: ProposalChange[],
  cuts: { key: string; field: MessageKey; limit: number; value: string }[],
): ProposalChange[] {
  return entries.map((entry) => {
    const over = cuts.find(
      ({ key, value, limit }) => key === entry.key && entry.after === cut(value, limit).trim(),
    );
    return over ? { ...entry, cut: over.limit } : entry;
  });
}

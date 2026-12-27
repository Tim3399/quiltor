// The author's choice for a proposal of a world extraction that may mean something the world has.
//
// Two cases ask (T-344 D-244, T-346 D-838):
// - A name in the manuscript fits several elements ("Herr Brandt" for Oda and Karl Brandt). The
//   server names the candidates; choosing one creates nothing. What the world has under that very
//   name by now stands beside them.
// - By now the world has an element or a moment of the same name and kind, for instance from an
//   earlier run. Choosing it adds the proposal to it.
// Nothing is created until the author chose, and what hangs on the proposal's tempId waits too.
import type { FigureState } from "../story-world";
import type { AssistantEntry } from "./conversationTypes";
import type { AssistantProposal } from "./model";
import { elementType, isSame, nameKey, proposalId } from "./proposals";
import { shortened } from "./shortened";

/** What the author chose: a candidate's id, or a new element. */
export const CREATE_NEW = "new";

/** Why a proposal cannot be applied yet, if it cannot. */
export type CandidateBlock = "choose" | "dependent";

export type Candidate = {
  id: string;
  /** Tells it apart from the other candidates. */
  name: string;
  /** It has the very name and kind, so the proposal is added to it. Without it the choice alone
   * settles which element is meant. */
  extend: boolean;
};

type Found = Omit<Candidate, "extend"> & { key: string; told: (string | undefined)[] };

/** What the world has, with what tells two of one name apart: the first is shown always. */
function entriesOf({ nodes, timeline = [] }: FigureState): Found[] {
  return [
    ...nodes.map(({ id, name, type, label, sub }) => ({
      id,
      name,
      key: nameKey(name, elementType(type)),
      told: [label, sub],
    })),
    ...timeline.map(({ id, title, date, note }) => ({
      id,
      name: title,
      key: nameKey(title, "moment"),
      told: [date, note],
    })),
  ];
}

/** What the world has under the name and kind of a proposal, or made from it already. */
function matches(proposal: AssistantProposal, entries: Found[]): Found[] {
  const moment = proposal.kind === "create_timeline_moment";
  if (!moment && proposal.kind !== "create_element") return [];
  const made = {
    id: proposalId(proposal.tempId, moment ? "t" : "n"),
    key: moment
      ? nameKey(proposal.moment.title, "moment")
      : nameKey(proposal.element.name, elementType(proposal.element.type)),
  };
  return entries
    .filter((entry) => isSame(made, entry))
    .sort((left, right) => Number(right.id === made.id) - Number(left.id === made.id));
}

const TOLD_CHARS = 60;

/** The candidates, each named so that the author can tell it from the others: by what is written
 * about it, else by a number. */
function toldApart(candidates: Candidate[], entries: Found[]): Candidate[] {
  const names = candidates.map((candidate) => {
    const { id, name, extend } = candidate;
    const twins = candidates.filter((other) => nameKey(name) === nameKey(other.name));
    const told = entries.find((entry) => entry.id === id)?.told ?? [];
    const shown = twins.length > 1 ? told : extend ? told.slice(0, 1) : [];
    const words = shortened(shown.filter(Boolean).join(" · "), TOLD_CHARS);
    return words ? `${name} (${words})` : name;
  });
  return candidates.map((candidate, index) => {
    const same = names.flatMap((name, at) => (name === names[index] ? [at] : []));
    const number = same.length > 1 ? ` · ${same.indexOf(index) + 1}` : "";
    return { ...candidate, name: `${names[index]}${number}` };
  });
}

/** Every string a proposal refers to another object by. */
function references(proposal: AssistantProposal): string[] {
  const found: string[] = [];
  const walk = (value: unknown) => {
    if (typeof value === "string") found.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk({ ...proposal, kind: undefined, tempId: undefined });
  return found;
}

/** ``proposal`` with every id in ``ids`` replaced by the one it stands for. */
function withIds(proposal: AssistantProposal, ids: Map<string, string>): AssistantProposal {
  if (!ids.size) return proposal;
  const swap = (value: unknown): unknown => {
    if (typeof value === "string") return ids.get(value) ?? value;
    if (Array.isArray(value)) return value.map(swap);
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, swap(item)]));
    return value;
  };
  return swap(proposal) as AssistantProposal;
}

type Answered = Pick<
  AssistantEntry,
  "reply" | "applied" | "dismissed" | "proposalEdits" | "candidateChoices"
>;

/** What the proposals of an answer still ask the author, and what applying them means. */
export function proposalChoices(entry: Answered, world: FigureState) {
  const { reply, applied, dismissed = [], proposalEdits = {}, candidateChoices = {} } = entry;
  const proposals = reply?.proposals ?? [];
  const entries = entriesOf(world);
  const offers = new Map<number, Candidate[]>();
  const open = new Set<string>();
  const ids = new Map<string, string>();
  proposals.forEach((original, index) => {
    if (!("tempId" in original)) return;
    const resolution = reply?.proposalEnvelopes?.[index]?.resolution;
    const ambiguous = original.kind === "create_element" && resolution?.outcome === "ambiguous";
    const candidates = ((ambiguous && resolution.candidates) || []).map(({ id, name }) => ({
      id,
      name,
      extend: false,
    }));
    if (reply?.mode === "world_extraction" && !applied.includes(index))
      for (const { id, name } of matches(proposalEdits[index] ?? original, entries))
        if (!candidates.some((candidate) => candidate.id === id))
          candidates.push({ id, name, extend: true });
    if (ambiguous || candidates.length) offers.set(index, toldApart(candidates, entries));
    const choice = chosen(index);
    if (!choice) {
      if (offers.has(index)) open.add(original.tempId);
    } else if (choice !== CREATE_NEW) ids.set(original.tempId, choice);
    else {
      // A second one of the same name: its own id may be taken by the first.
      const again = `${original.tempId}:again`;
      const id = proposalId(again, original.kind === "create_element" ? "n" : "t");
      const second = applied.includes(index)
        ? entries.some((entry) => entry.id === id)
        : candidates.some(({ extend }) => extend);
      if (second) ids.set(original.tempId, again);
    }
  });

  /** The author's choice, unless the proposal or the world has changed since and it is moot. */
  function chosen(index: number): string | undefined {
    const choice = candidateChoices[index];
    if (applied.includes(index)) return choice;
    const offer = offers.get(index) ?? [];
    const ignored = dismissed.includes(index);
    if (
      offer.some(({ id }) => id === choice) ||
      (choice === CREATE_NEW && offer.length && !ignored)
    )
      return choice;
    // An ignored one makes nothing: where only one is there under its name, that one is meant.
    return ignored && offer.length === 1 ? offer[0].id : undefined;
  }

  const referred = (index: number) => references(proposalEdits[index] ?? proposals[index]);

  return {
    offer: (index: number) => offers.get(index),
    chosen,
    /** Whether the author is asked about proposal ``index``. About an ignored one only where
     * several are there and something that is still to be applied hangs on it. */
    asks(index: number): boolean {
      const offer = offers.get(index);
      if (!offer?.length || applied.includes(index)) return false;
      if (!dismissed.includes(index)) return true;
      const original = proposals[index];
      return (
        offer.length > 1 &&
        "tempId" in original &&
        proposals.some(
          (_, other) =>
            !applied.includes(other) &&
            !dismissed.includes(other) &&
            referred(other).includes(original.tempId),
        )
      );
    },
    /** Whether proposal ``index`` must wait for a choice, and why. */
    block(index: number): CandidateBlock | null {
      if (offers.has(index) && !chosen(index)) return "choose";
      return referred(index).some((value) => open.has(value)) ? "dependent" : null;
    },
    /** What applying ``proposal`` changes in the world; null when the choice alone settles it. */
    change(index: number, proposal: AssistantProposal): AssistantProposal | null {
      const choice = chosen(index);
      if (!choice || choice === CREATE_NEW) return withIds(proposal, ids);
      // A name that fits several is settled by the choice, unless the author has written more.
      const { extend } = offers.get(index)?.find(({ id }) => id === choice) ?? {};
      if (!extend && !proposalEdits[index]) return null;
      const original = proposals[index];
      if (proposal.kind === "create_element" && original.kind === "create_element")
        return { ...proposal, into: { id: choice, read: original.element } };
      if (proposal.kind === "create_timeline_moment" && original.kind === "create_timeline_moment")
        return { ...proposal, into: { id: choice, read: original.moment } };
      return null;
    },
  };
}

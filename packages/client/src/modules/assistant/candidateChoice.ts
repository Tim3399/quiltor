// The author's choice for a proposal of a world extraction that may mean something the world has.
//
// Two cases ask (T-344 D-244, T-346 D-838):
// - A name in the manuscript fits several elements ("Herr Brandt" for Oda and Karl Brandt). The
//   server names the candidates; choosing one creates nothing.
// - By now the world has an element or a moment of the same name and kind, for instance from an
//   earlier run. Choosing it adds the proposal to it.
// Nothing is created until the author chose, and what hangs on the proposal's tempId waits too.
import type { FigureState } from "../story-world";
import type { AssistantEntry } from "./conversationTypes";
import type { AssistantProposal } from "./model";
import { elementType, proposalId } from "./proposals";

/** What the author chose: a candidate's id, or a new element. */
export const CREATE_NEW = "new";

/** Why a proposal cannot be applied yet, if it cannot. */
export type CandidateBlock = "choose" | "dependent";

export type CandidateOffer = {
  candidates: { id: string; name: string }[];
  /** They are in the world under this very name and kind. */
  inWorld: boolean;
};

const plain = (name: string | undefined) =>
  (name ?? "").trim().replace(/\s+/g, " ").toLocaleLowerCase();

/** What the world has under the name and kind of a proposal, or made from it already. */
function worldLookup({ nodes, timeline = [] }: FigureState) {
  const named = [
    ...nodes.map(({ id, name, label, type }) => ({
      id,
      name: label ? `${name} (${label})` : name,
      key: `${elementType(type)}:${plain(name)}`,
    })),
    ...timeline.map(({ id, title }) => ({ id, name: title, key: `moment:${plain(title)}` })),
  ];
  const found = new Map<string, CandidateOffer["candidates"]>();
  for (const { id, name, key } of named)
    for (const by of [`id:${id}`, key]) found.set(by, [...(found.get(by) ?? []), { id, name }]);
  return (proposal: AssistantProposal): CandidateOffer["candidates"] => {
    const moment = proposal.kind === "create_timeline_moment";
    if (!moment && proposal.kind !== "create_element") return [];
    const name = plain(moment ? proposal.moment.title : proposal.element.name);
    const key = `${moment ? "moment" : elementType(proposal.element.type)}:${name}`;
    const made = found.get(`id:${proposalId(proposal.tempId, moment ? "t" : "n")}`) ?? [];
    const same = name ? (found.get(key) ?? []) : [];
    return [...made, ...same.filter(({ id }) => id !== made[0]?.id)];
  };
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

type Answered = Pick<AssistantEntry, "reply" | "applied" | "proposalEdits" | "candidateChoices">;

/** What the proposals of an answer still ask the author, and what applying them means. */
export function proposalChoices(entry: Answered, world: FigureState) {
  const { reply, applied, proposalEdits = {}, candidateChoices = {} } = entry;
  const proposals = reply?.proposals ?? [];
  const inWorld = worldLookup(world);
  const offers = new Map<number, CandidateOffer>();
  const open = new Set<string>();
  const ids = new Map<string, string>();
  proposals.forEach((original, index) => {
    if (!("tempId" in original)) return;
    const resolution = reply?.proposalEnvelopes?.[index]?.resolution;
    const ambiguous = original.kind === "create_element" && resolution?.outcome === "ambiguous";
    if (ambiguous) offers.set(index, { candidates: resolution.candidates ?? [], inWorld: false });
    else if (reply?.mode === "world_extraction" && !applied.includes(index)) {
      const candidates = inWorld(proposalEdits[index] ?? original);
      if (candidates.length) offers.set(index, { candidates, inWorld: true });
    }
    const choice = chosen(index);
    if (!choice) {
      if (offers.has(index)) open.add(original.tempId);
    } else if (choice !== CREATE_NEW) ids.set(original.tempId, choice);
    // A second one of the same name: its own id may be taken by the first.
    else if (!ambiguous) ids.set(original.tempId, `${original.tempId}:again`);
  });

  /** The author's choice, unless the proposal or the world has changed since and it is moot. */
  function chosen(index: number): string | undefined {
    const choice = candidateChoices[index];
    if (!choice || applied.includes(index)) return choice;
    const offer = offers.get(index);
    if (!offer) return undefined;
    const known = choice === CREATE_NEW || offer.candidates.some(({ id }) => id === choice);
    return known || !offer.inWorld ? choice : undefined;
  }

  return {
    offer: (index: number) => offers.get(index),
    chosen,
    /** Whether proposal ``index`` must wait for a choice, and why. */
    block(index: number): CandidateBlock | null {
      if (offers.has(index) && !chosen(index)) return "choose";
      const proposal = proposalEdits[index] ?? proposals[index];
      return references(proposal).some((value) => open.has(value)) ? "dependent" : null;
    },
    /** What applying ``proposal`` changes in the world; null when the choice alone settles it. */
    change(index: number, proposal: AssistantProposal): AssistantProposal | null {
      const choice = chosen(index);
      if (!choice || choice === CREATE_NEW) return withIds(proposal, ids);
      // A name that fits several is settled by the choice, unless the author has written more.
      if (!offers.get(index)?.inWorld && !proposalEdits[index]) return null;
      const original = proposals[index];
      if (proposal.kind === "create_element" && original.kind === "create_element")
        return { ...proposal, into: { id: choice, read: original.element } };
      if (proposal.kind === "create_timeline_moment" && original.kind === "create_timeline_moment")
        return { ...proposal, into: { id: choice, read: original.moment } };
      return null;
    },
  };
}

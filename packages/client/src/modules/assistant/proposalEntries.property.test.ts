// Random cards, ticks, edits and orders of accepting: the world differs afterwards exactly by the
// entries that were shown, and no text of the author is gone without its tick (T-707 F2, D-863).
import { expect, it } from "vitest";
import type { FigureState } from "../story-world";
import type { AssistantProposal } from "./model";
import { proposalChanges } from "./proposalChanges";
import { applyAssistantProposalsWithResult, type ProposalChange } from "./proposals";

const t = (key: string) => key;

function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  return {
    chance: (share: number) => next() < share,
    of: <T>(items: T[]) => items[Math.floor(next() * items.length)] as T,
  };
}

const TEXTS = ["", "eins", "zwei", "drei"];
const NAMES = ["Alpha", "Beta", "Gamma"];
const MOMENT = "fair";

/** Every text of the world by the place an entry names it with. */
function texts(world: FigureState): Map<string, string> {
  const found = new Map<string, string>();
  const put = (place: string, value: string | undefined) => {
    if (value) found.set(place, value);
  };
  for (const node of world.nodes) {
    put(`${node.id}:label`, node.label);
    put(`${node.id}:sub`, node.sub);
    put(`${node.id}:notes`, node.profile?.notes);
    for (const field of node.profile?.fields ?? [])
      put(`${node.id}:field::${field.key.toLowerCase()}`, field.value);
    for (const { alias } of node.aliases ?? [])
      put(`${node.id}:alias::${alias.toLowerCase()}`, alias);
  }
  for (const moment of world.timeline ?? []) {
    put(`${moment.id}:date`, moment.date);
    put(`${moment.id}:note`, moment.note);
  }
  for (const edge of world.edges)
    for (const version of edge.versions ?? [])
      put(`${edge.id}@${version.momentId}:label`, version.label);
  return found;
}

it("changes exactly the shown entries, and no text of the author without its tick", () => {
  let changedPlaces = 0;
  for (let seed = 1; seed <= 600; seed += 1) {
    const dice = random(seed);
    const written = () => (dice.chance(0.5) ? dice.of(TEXTS) : "");
    const node = (id: string) => ({
      id,
      x: 0,
      y: 0,
      name: id,
      label: written(),
      sub: written(),
      aliases: dice.chance(0.3) ? [{ alias: dice.of(NAMES), source: "manual" as const }] : [],
      profile: {
        notes: written(),
        fields: dice.chance(0.5) ? [{ id: `${id}-f`, key: "Zzfeld", value: written() }] : [],
      },
    });
    let world: FigureState = {
      nodes: [node("a"), node("b")],
      edges: [{ id: "e", from: "a", to: "b", label: written() }],
      timeline: [{ id: MOMENT, title: "Markt", date: written(), note: written() }],
    };
    const patch = () => ({
      ...(dice.chance(0.5) ? { label: dice.of(TEXTS) } : {}),
      ...(dice.chance(0.6) ? { sub: dice.of(TEXTS) } : {}),
      ...(dice.chance(0.3)
        ? { aliases: [{ alias: dice.of(NAMES), source: "assistant" as const }] }
        : {}),
      ...(dice.chance(0.4)
        ? {
            profile: {
              notes: dice.of(TEXTS),
              fields: [{ id: "x", key: "Zzfeld", value: dice.of(TEXTS) }],
            },
          }
        : {}),
    });
    const proposals: AssistantProposal[] = Array.from({ length: 4 }, (_, at) => {
      const kind = dice.of(["update", "update", "update", "moment", "relationship"]);
      if (kind === "moment")
        return {
          kind: "create_timeline_moment",
          tempId: `new:moment:${at}`,
          moment: { date: dice.of(TEXTS), note: dice.of(TEXTS) },
          into: { id: MOMENT },
        };
      if (kind === "relationship")
        return {
          kind: "set_relationship_at_moment",
          relationshipId: "e",
          momentId: MOMENT,
          patch: { label: dice.of(TEXTS) },
        };
      return { kind: "update_element", elementId: dice.of(["a", "b"]), patch: patch() };
    });
    const open = new Set(proposals.map((_proposal, at) => at));
    for (let round = 0; round < 6 && open.size; round += 1) {
      const chosen = dice.chance(0.4) ? [...open] : [...open].filter(() => dice.chance(0.5));
      if (!chosen.length) continue;
      const shown: ProposalChange[][] = [];
      const sent = chosen.map((at, offset) => {
        const proposal = proposals[at] as AssistantProposal;
        // A card may hold less than its proposal would write: the rest stays.
        shown[offset] = proposalChanges(world, proposal, t).filter(() => dice.chance(0.85));
        const replace = Object.fromEntries(
          shown[offset]
            .filter((entry) => entry.choose && dice.chance(0.5))
            .map((entry) => [entry.place, entry.before as string]),
        );
        return { ...proposal, replace } as AssistantProposal;
      });
      // The author writes between seeing a card and accepting it.
      if (dice.chance(0.3))
        world = {
          ...world,
          nodes: world.nodes.map((item) =>
            item.id === "a" ? { ...item, sub: "selbst", label: "selbst" } : item,
          ),
        };
      const result = applyAssistantProposalsWithResult(world, sent, t, shown);
      const was = texts(world);
      const is = texts(result.state);
      const where = `seed ${seed}, round ${round}`;
      for (const place of new Set([...was.keys(), ...is.keys()])) {
        const old = was.get(place);
        const now = is.get(place);
        if (old === now) continue;
        changedPlaces += 1;
        // The note of an element that gets another field keeps its own text; all else is shown.
        const entries = shown.flatMap((list, offset) =>
          list.map((entry) => ({ entry, proposal: sent[offset] as AssistantProposal })),
        );
        const match = entries.find(
          ({ entry, proposal }) =>
            entry.place === place &&
            entry.after === now &&
            entry.before === old &&
            (!entry.choose || ("replace" in proposal && proposal.replace?.[place] === old)),
        );
        expect(match, `${where}: ${place} ${old} -> ${now}`).toBeDefined();
      }
      world = result.state;
      for (const offset of result.appliedIndices) open.delete(chosen[offset] as number);
    }
  }
  expect(changedPlaces).toBeGreaterThan(500);
});

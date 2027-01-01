// Random cards, ticks, edits and orders of accepting, for every kind of proposal. The world differs
// afterwards exactly by the entries that were shown; what was shown and chosen is written or
// counted; no text of the author is gone without its tick (T-707, D-863).
import { expect, it } from "vitest";
import type { FigureState } from "../story-world";
import type { AssistantProposal } from "./model";
import { proposalChanges } from "./proposalChanges";
import { applyAssistantProposalsWithResult, type ProposalChange, proposalId } from "./proposals";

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
const yes = (value: boolean) => (value ? "proposalYes" : "proposalNo");
const capital = (value: string) => value[0]?.toUpperCase() + value.slice(1);

/** Everything of the world an entry can write, by the place it names and as a card words it. */
function places(world: FigureState): Map<string, string> {
  const found = new Map<string, string>();
  const put = (place: string, value: string | undefined) => {
    if (value) found.set(place, value);
  };
  const title = (id?: string) => world.timeline?.find((moment) => moment.id === id)?.title;
  for (const node of world.nodes.filter(({ id }) => id === "a" || id === "b")) {
    for (const key of ["name", "label", "sub"] as const) put(`${node.id}:${key}`, node[key]);
    put(`${node.id}:notes`, node.profile?.notes);
    for (const field of node.profile?.fields ?? [])
      put(`${node.id}:field::${field.key.toLowerCase()}`, field.value);
    for (const { alias } of node.aliases ?? [])
      put(`${node.id}:alias::${alias.toLowerCase()}`, alias);
    put(`${node.id}:death`, title(node.diedMomentId));
    put("positions", `${found.get("positions") ?? ""}${node.x},${node.y};`);
  }
  for (const moment of world.timeline ?? []) {
    put(`${moment.id}:date`, moment.date);
    put(`${moment.id}:note`, moment.note);
  }
  // The one edge of the world as it stands at the one moment the proposals speak of.
  const edge = world.edges.find(({ id }) => id === "e");
  if (edge) {
    const version = edge.versions?.find(({ momentId }) => momentId === MOMENT);
    const now = { ...edge, ...version };
    put(`e@${MOMENT}:label`, now.label);
    put(`e@${MOMENT}:active`, yes(now.active ?? true));
    put(`e@${MOMENT}:directed`, yes(!!now.directed));
    put(`e@${MOMENT}:lineStyle`, `edgeLine${capital(now.lineStyle ?? "solid")}`);
    put(`e@${MOMENT}:color`, `edgeColor${capital(now.color ?? "auto")}`);
    put(`e@${MOMENT}:kinship`, yes(now.relationshipKind === "kinship"));
  }
  for (const entry of world.presence ?? [])
    put(
      `${entry.elementId}@${entry.momentId ?? ""}:place`,
      world.nodes.find(({ id }) => id === entry.placeId)?.name,
    );
  return found;
}

it("writes what was shown and chosen, nothing else, and counts the rest", () => {
  const reached = new Set<string>();
  const made = new Set<string>();
  let refusals = 0;
  for (let seed = 1; seed <= 1500; seed += 1) {
    const dice = random(seed);
    const written = () => (dice.chance(0.5) ? dice.of(TEXTS) : "");
    const node = (id: string) => ({
      id,
      x: 0,
      y: 0,
      name: id,
      type: "person" as const,
      label: written(),
      sub: written(),
      aliases: dice.chance(0.3) ? [{ alias: dice.of(NAMES), source: "manual" as const }] : [],
      profile: {
        notes: written(),
        fields: dice.chance(0.5) ? [{ id: `${id}-f`, key: "Zzfeld", value: written() }] : [],
      },
    });
    const home = (id: string) => ({ id, x: 0, y: 0, name: `Ort ${id}`, type: "ort" as const });
    let world: FigureState = {
      nodes: [node("a"), node("b"), home("o"), home("p")],
      edges: [{ id: "e", from: "a", to: "b", label: written() }],
      timeline: [
        { id: MOMENT, title: "Markt", date: written(), note: written() },
        { id: "later", title: "Danach" },
      ],
    };
    const element = () => dice.of(["a", "b"]);
    const moment = () => dice.of([MOMENT, "later"]);
    const patch = () => ({
      ...(dice.chance(0.2) ? { name: dice.of(TEXTS) } : {}),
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
    const proposals: AssistantProposal[] = Array.from({ length: 5 }, (_, at) => {
      const kind = dice.of([
        "update",
        "update",
        "moment",
        "version",
        "death",
        "presence",
        "element",
        "newMoment",
        "relationship",
        "arrange",
      ]);
      if (kind === "moment")
        return {
          kind: "create_timeline_moment",
          tempId: `new:moment:${at}`,
          moment: { date: dice.of(TEXTS), note: dice.of(TEXTS) },
          into: { id: MOMENT },
        };
      if (kind === "version")
        return {
          kind: "set_relationship_at_moment",
          relationshipId: "e",
          momentId: MOMENT,
          patch: {
            label: dice.of(TEXTS),
            ...(dice.chance(0.5) ? { active: dice.chance(0.5) } : {}),
            ...(dice.chance(0.5) ? { directed: dice.chance(0.5) } : {}),
            ...(dice.chance(0.5) ? { lineStyle: dice.of(["solid", "dashed"] as const) } : {}),
            ...(dice.chance(0.5) ? { color: dice.of(["auto", "gold"] as const) } : {}),
            ...(dice.chance(0.5)
              ? { relationshipKind: dice.of(["general", "kinship"] as const) }
              : {}),
          },
        };
      if (kind === "death")
        return { kind: "mark_deceased", elementId: element(), momentId: moment() };
      if (kind === "presence")
        return {
          kind: "set_presence",
          elementId: element(),
          placeId: dice.of(["o", "p"]),
          momentId: moment(),
        };
      if (kind === "element")
        return {
          kind: "create_element",
          tempId: `new:${at}`,
          element: { name: `Neu ${at}`, label: dice.of(TEXTS), sub: dice.of(TEXTS) },
        };
      if (kind === "newMoment")
        return {
          kind: "create_timeline_moment",
          tempId: `new:moment:${at}`,
          moment: { title: `Zeit ${at}`, note: dice.of(TEXTS) },
        };
      if (kind === "relationship")
        return {
          kind: "create_relationship",
          relationship: { from: element(), to: element(), label: dice.of(TEXTS), directed: true },
        };
      if (kind === "arrange") return { kind: "arrange_elements", strategy: "grid" };
      return { kind: "update_element", elementId: element(), patch: patch() };
    });
    const open = new Set(proposals.map((_proposal, at) => at));
    for (let round = 0; round < 6 && open.size; round += 1) {
      const chosen = dice.chance(0.4) ? [...open] : [...open].filter(() => dice.chance(0.5));
      if (!chosen.length) continue;
      const shown: ProposalChange[][] = [];
      const sent = chosen.map((at, offset) => {
        const proposal = proposals[at] as AssistantProposal;
        // A card may hold less than its proposal would write: the rest stays.
        shown[offset] = proposalChanges(world, proposal, t).filter(() => dice.chance(0.9));
        const replace = Object.fromEntries(
          shown[offset]
            .filter((entry) => entry.choose && dice.chance(0.5))
            .map((entry) => [entry.place, entry.before as string]),
        );
        return { ...proposal, replace } as AssistantProposal;
      });
      // The author writes, or empties, between seeing a card and accepting it.
      if (dice.chance(0.3)) {
        const own = dice.of(["selbst", ""]);
        world = {
          ...world,
          nodes: world.nodes.map((item) =>
            item.id === "a" ? { ...item, sub: own, label: own } : item,
          ),
        };
      }
      const result = applyAssistantProposalsWithResult(world, sent, t, shown);
      const was = places(world);
      const is = places(result.state);
      const where = `seed ${seed}, round ${round}`;
      const ticked = (entry: ProposalChange, offset: number) =>
        !entry.choose ||
        (sent[offset] as { replace?: Record<string, string> }).replace?.[entry.place] ===
          entry.before;
      const all = shown.flatMap((list, offset) => list.map((entry) => ({ entry, offset })));

      for (const place of new Set([...was.keys(), ...is.keys()])) {
        const old = was.get(place);
        const now = is.get(place);
        if (old === now) continue;
        reached.add(place.split(":").at(-1) as string);
        const match = all.find(
          ({ entry, offset }) =>
            entry.place === place &&
            ticked(entry, offset) &&
            (place === "positions" ||
              (entry.after === now &&
                // A relationship without a version of its own shows no label of its own.
                (entry.before === old || entry.before === undefined))),
        );
        expect(match, `${where}: ${place} ${old} -> ${now}`).toBeDefined();
        if (match?.entry.before === undefined && !/^(positions$|e@)/.test(place))
          expect(old, `${where}: ${place} was written over unshown`).toBeUndefined();
      }

      const skipped = new Set(result.skipped.map(({ index }) => index));
      chosen.forEach((_at, offset) => {
        // Closed are exactly those with nothing left over and nothing skipped.
        expect(result.appliedIndices.includes(offset), `${where}: card ${offset}`).toBe(
          !skipped.has(offset) && !result.left[offset],
        );
        if (result.left[offset]) refusals += 1;
      });
      for (const { entry, offset } of all) {
        if (entry.info || !ticked(entry, offset) || !result.appliedIndices.includes(offset))
          continue;
        const proposal = proposals[chosen[offset] as number] as AssistantProposal;
        // What is made anew has no place in `places`; it is looked at below.
        const anew =
          proposal.kind === "create_relationship" ||
          (proposal.kind === "create_element" && !proposal.into) ||
          (proposal.kind === "create_timeline_moment" && !proposal.into);
        if (anew || entry.place === "positions") continue;
        expect(is.get(entry.place), `${where}: shown ${entry.place} not written`).toBe(entry.after);
      }
      for (const offset of result.appliedIndices) {
        const proposal = proposals[chosen[offset] as number] as AssistantProposal;
        if (proposal.kind === "create_element") {
          const there = result.state.nodes.find(
            ({ id }) => id === proposalId(proposal.tempId, "n"),
          );
          expect(there, `${where}: element`).toBeDefined();
          made.add("element");
        }
        if (proposal.kind === "create_timeline_moment" && !proposal.into) {
          const id = proposalId(proposal.tempId, "t");
          expect(
            result.state.timeline?.some((item) => item.id === id),
            where,
          ).toBe(true);
          made.add("moment");
        }
        if (proposal.kind === "create_relationship") made.add("relationship");
      }
      world = result.state;
      for (const offset of result.appliedIndices) open.delete(chosen[offset] as number);
    }
  }
  for (const kind of [
    "name",
    "label",
    "sub",
    "notes",
    "date",
    "note",
    "death",
    "place",
    "active",
    "directed",
    "lineStyle",
    "color",
    "kinship",
    "positions",
  ])
    expect(reached, kind).toContain(kind);
  expect([...made].sort()).toEqual(["element", "moment", "relationship"]);
  expect(refusals).toBeGreaterThan(100);
});

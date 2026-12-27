import { describe, expect, it } from "vitest";
import type { FigureState } from "../story-world";
import { CREATE_NEW, proposalChoices } from "./candidateChoice";
import type { AssistantProposal, AssistantReply } from "./model";
import { applyAssistantProposalsWithResult, proposalId } from "./proposals";

const AMBIGUOUS: AssistantProposal = {
  kind: "create_element",
  tempId: "new:e1:brandt",
  element: { type: "person", name: "Herr Brandt" },
};
const PLAIN: AssistantProposal = {
  kind: "create_element",
  tempId: "new:e1:ilka",
  element: { type: "person", name: "Ilka Kornatz" },
};
const DEPENDENT: AssistantProposal = {
  kind: "create_relationship",
  relationship: {
    from: "new:e1:brandt",
    to: "x-wenke",
    label: "verwaltet",
    directed: true,
    lineStyle: "solid",
    relationshipKind: "general",
    color: "auto",
  },
} as AssistantProposal;

function reply(): AssistantReply {
  return {
    ok: true,
    message: "",
    citations: [],
    sources: [],
    mode: "world_extraction",
    proposals: [PLAIN, AMBIGUOUS, DEPENDENT],
    proposalEnvelopes: [
      { proposal: PLAIN, evidence: [] },
      {
        proposal: AMBIGUOUS,
        evidence: [],
        resolution: {
          operation: "element",
          outcome: "ambiguous",
          status: "ambiguous",
          resolvedId: null,
          candidateIds: ["oda", "x-karl"],
          candidates: [
            { id: "oda", name: "Oda Brandt", kind: "person" },
            { id: "x-karl", name: "Karl Brandt", kind: "person" },
          ],
        },
      },
      { proposal: DEPENDENT, evidence: [] },
    ],
  } as AssistantReply;
}

const EMPTY: FigureState = { nodes: [], edges: [], timeline: [] };

describe("candidate choice (T-344)", () => {
  const choices = (candidateChoices: Record<number, string>, edits = {}) =>
    proposalChoices({ reply: reply(), applied: [], candidateChoices, proposalEdits: edits }, EMPTY);

  it("holds back the ambiguous proposal and what hangs on it until the author chooses", () => {
    expect([0, 1, 2].map(choices({}).block)).toEqual([null, "choose", "dependent"]);
    expect([0, 1, 2].map(choices({ 1: "oda" }).block)).toEqual([null, null, null]);
  });

  it("points what hangs on a chosen candidate at that element and creates nothing", () => {
    const { change } = choices({ 1: "oda" });
    expect(change(1, AMBIGUOUS)).toBeNull();
    expect(change(2, DEPENDENT)).toMatchObject({ relationship: { from: "oda", to: "x-wenke" } });
  });

  it("creates the element when the author chooses a new one", () => {
    const { change } = choices({ 1: CREATE_NEW });
    expect(change(1, AMBIGUOUS)).toEqual(AMBIGUOUS);
    expect(change(2, DEPENDENT)).toEqual(DEPENDENT);
  });

  it("does not drop what the author wrote into a proposal that means a candidate", () => {
    const edited = { ...AMBIGUOUS, element: { type: "person", name: "Herr Brandt", sub: "Wirt" } };
    const change = choices({ 1: "oda" }, { 1: edited }).change(1, edited as AssistantProposal);
    expect(change).toMatchObject({ element: { sub: "Wirt" }, into: { id: "oda" } });
  });
});

describe("what the world has already (T-346, D-838)", () => {
  const element = (name: string, more = {}): AssistantProposal => ({
    kind: "create_element",
    tempId: `entry:new:${name}`,
    element: { type: "person", name, ...more },
  });
  const moment = (title: string, more = {}): AssistantProposal => ({
    kind: "create_timeline_moment",
    tempId: `entry:time:${title}`,
    moment: { title, ...more },
  });
  const WORLD: FigureState = {
    nodes: [
      { id: "ada", x: 0, y: 0, type: "person", name: "Ada  Quill", label: "Wirtin", sub: "" },
      { id: "inn", x: 0, y: 0, type: "ort", name: "Bela" },
    ],
    edges: [],
    timeline: [{ id: "fair", title: "Der Markt" }],
  };
  const answer = (proposals: AssistantProposal[], mode = "world_extraction") =>
    ({ ok: true, message: "", sources: [], mode, proposals }) as AssistantReply;
  const none = (key: string) => key;

  it("asks for an element and a moment of the same name and kind, and for no other", () => {
    const proposals = [
      element("ada quill "),
      moment("der markt"),
      element("Bela"),
      moment("Ada Quill"),
      element("Cora"),
    ];
    const { offer, block } = proposalChoices({ reply: answer(proposals), applied: [] }, WORLD);
    expect(proposals.map((_, index) => block(index))).toEqual([
      "choose",
      "choose",
      null,
      null,
      null,
    ]);
    expect(offer(0)).toEqual({
      candidates: [{ id: "ada", name: "Ada  Quill (Wirtin)" }],
      inWorld: true,
    });
    expect(offer(1)?.candidates).toEqual([{ id: "fair", name: "Der Markt" }]);
  });

  it("asks nothing in a chat, nor for a proposal that is applied", () => {
    const proposals = [element("Ada Quill")];
    const chat = proposalChoices({ reply: answer(proposals, "chat"), applied: [] }, WORLD);
    expect(chat.block(0)).toBeNull();
    const applied = proposalChoices({ reply: answer(proposals), applied: [0] }, WORLD);
    expect(applied.offer(0)).toBeUndefined();
  });

  it("asks as well when the element was made from this very proposal and renamed", () => {
    const proposal = element("Ada");
    const made = { ...WORLD.nodes[0], id: proposalId("entry:new:Ada", "n"), name: "Adele" };
    const { offer } = proposalChoices(
      { reply: answer([proposal]), applied: [] },
      { ...WORLD, nodes: [made] },
    );
    expect(offer(0)?.candidates).toEqual([{ id: made.id, name: "Adele (Wirtin)" }]);
  });

  it("adds to it: fills what is missing, and takes over what the author wrote", () => {
    const read = element("Ada Quill", { label: "Köchin", sub: "Liest viel" });
    const plain = { reply: answer([read]), applied: [], candidateChoices: { 0: "ada" } };
    const applied = (proposal: AssistantProposal, entry = {}) => {
      const change = proposalChoices({ ...plain, ...entry }, WORLD).change(0, proposal);
      return applyAssistantProposalsWithResult(WORLD, change ? [change] : [], none);
    };
    const { state, appliedIndices } = applied(read);
    expect(appliedIndices).toEqual([0]);
    expect(state.nodes).toHaveLength(2);
    expect(state.nodes[0]).toMatchObject({
      id: "ada",
      name: "Ada  Quill",
      label: "Wirtin",
      sub: "Liest viel",
    });
    const edited = element("Ada Quill", { label: "Wirtin im Krug", sub: "Liest viel" });
    const own = applied(edited, { proposalEdits: { 0: edited } });
    expect(own.state.nodes[0].label).toBe("Wirtin im Krug");
  });

  it("adds a moment to the one that is there", () => {
    const read = moment("Der Markt", { note: "Es regnet", date: "3. Mai" });
    const { change } = proposalChoices(
      { reply: answer([read]), applied: [], candidateChoices: { 0: "fair" } },
      WORLD,
    );
    const { state } = applyAssistantProposalsWithResult(
      WORLD,
      [change(0, read) as AssistantProposal],
      none,
    );
    expect(state.timeline).toEqual([
      { id: "fair", title: "Der Markt", note: "Es regnet", date: "3. Mai" },
    ]);
  });

  it("makes a second one when the author wants it, also with the id of the first", () => {
    const proposal = element("Ada");
    const first = applyAssistantProposalsWithResult(EMPTY, [proposal], none).state;
    const hangs: AssistantProposal = {
      kind: "update_element",
      elementId: "entry:new:Ada",
      patch: { label: "die Jüngere" },
    };
    const { change } = proposalChoices(
      { reply: answer([proposal, hangs]), applied: [], candidateChoices: { 0: CREATE_NEW } },
      first,
    );
    const changes = [change(0, proposal), change(1, hangs)] as AssistantProposal[];
    const { state } = applyAssistantProposalsWithResult(first, changes, none);
    expect(state.nodes.map(({ name, label }) => [name, label])).toEqual([
      ["Ada", ""],
      ["Ada", "die Jüngere"],
    ]);
  });

  it("asks again when the chosen element is gone", () => {
    const entry = {
      reply: answer([element("Ada Quill")]),
      applied: [],
      candidateChoices: { 0: "x" },
    };
    expect(proposalChoices(entry, WORLD).block(0)).toBe("choose");
  });
});

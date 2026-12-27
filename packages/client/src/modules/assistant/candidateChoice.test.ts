import { describe, expect, it } from "vitest";
import { decodeStoryWorldV1 } from "../../platform";
import type { FigureState } from "../story-world";
import { CREATE_NEW, proposalChoices } from "./candidateChoice";
import type { AssistantProposal, AssistantReply } from "./model";
import { applyAssistantProposalsWithResult, proposalId } from "./proposals";
import { ticked } from "./proposalTicks.testSupport";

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

  it("offers who bears the very name by now beside the candidates (F-N20s7-3)", () => {
    const node = { x: 0, y: 0, type: "person" as const };
    const world: FigureState = {
      ...EMPTY,
      nodes: [
        { ...node, id: "oda", name: "Oda Brandt" },
        { ...node, id: "herr", name: "Herr Brandt" },
      ],
    };
    const chosen = (choice: string) =>
      proposalChoices({ reply: reply(), applied: [], candidateChoices: { 1: choice } }, world);
    expect(chosen("").offer(1)).toEqual([
      { id: "oda", name: "Oda Brandt", extend: false },
      { id: "x-karl", name: "Karl Brandt", extend: false },
      { id: "herr", name: "Herr Brandt", extend: true },
    ]);
    expect(chosen("").block(1)).toBe("choose");
    expect(chosen("herr").change(1, AMBIGUOUS)).toMatchObject({ into: { id: "herr" } });
    expect(chosen("herr").change(2, DEPENDENT)).toMatchObject({ relationship: { from: "herr" } });
    expect(chosen("oda").change(1, AMBIGUOUS)).toBeNull();
    // A candidate that bears the name itself stands there once.
    world.nodes = [{ ...node, id: "oda", name: "Herr Brandt" }];
    expect(chosen("").offer(1)).toHaveLength(2);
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
    expect(offer(0)).toEqual([{ id: "ada", name: "Ada  Quill (Wirtin)", extend: true }]);
    expect(offer(1)).toEqual([{ id: "fair", name: "Der Markt", extend: true }]);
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
    expect(offer(0)).toEqual([{ id: made.id, name: "Adele (Wirtin)", extend: true }]);
  });

  it("adds to it: fills what is missing, and replaces only what the author ticked", () => {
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
    // The label is written already: theirs stays until the author ticks "replace".
    expect(own.state.nodes[0].label).toBe("Wirtin");
    const chosen = proposalChoices({ ...plain, proposalEdits: { 0: edited } }, WORLD).change(
      0,
      edited,
    ) as AssistantProposal;
    const { replace } = ticked(WORLD, chosen, "label") as { replace?: Record<string, string> };
    const withTick = { ...edited, replace } as AssistantProposal;
    expect(applied(withTick, { proposalEdits: { 0: withTick } }).state.nodes[0].label).toBe(
      "Wirtin im Krug",
    );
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

  it("gives what is applied later to the element that was chosen before (F-N20s9-3)", () => {
    const read = { ...element("Ada Quill"), tempId: "new:entry:1" } as AssistantProposal;
    const later: AssistantProposal = {
      kind: "create_relationship",
      relationship: {
        ...(DEPENDENT as { relationship: object }).relationship,
        from: "new:entry:1",
        to: "inn",
      },
    } as AssistantProposal;
    // Another page made an element from this very proposal already.
    const made = { ...WORLD.nodes[0], id: proposalId("new:entry:1", "n") };
    const before = { ...WORLD, nodes: [...WORLD.nodes, made] };
    for (const choice of ["ada", CREATE_NEW]) {
      const entry = { reply: answer([read, later]), applied: [], candidateChoices: { 0: choice } };
      const first = proposalChoices(entry, before).change(0, read) as AssistantProposal;
      const { state } = applyAssistantProposalsWithResult(before, [first], none);
      const second = proposalChoices({ ...entry, applied: [0] }, state);
      expect(second.block(1)).toBeNull();
      const change = second.change(1, later) as AssistantProposal;
      const result = applyAssistantProposalsWithResult(state, [change], none);
      expect(result.appliedIndices).toEqual([0]);
      expect(result.state.edges[0].from).toBe(choice === "ada" ? "ada" : state.nodes[3].id);
      expect(state.nodes).toHaveLength(choice === "ada" ? 3 : 4);
    }
  });

  it("gives what hangs on an ignored one to the one that is there (F-N20s7-2)", () => {
    const hangs: AssistantProposal = {
      kind: "update_element",
      elementId: "entry:new:Ada Quill",
      patch: { label: "Köchin" },
    };
    const entry = { reply: answer([element("Ada Quill"), hangs]), applied: [], dismissed: [0] };
    const one = proposalChoices(entry, WORLD);
    expect([one.asks(0), one.block(1)]).toEqual([false, null]);
    expect(one.change(1, hangs)).toMatchObject({ elementId: "ada" });
    // Chosen before it was ignored: an ignored one makes nothing.
    const anew = proposalChoices({ ...entry, candidateChoices: { 0: CREATE_NEW } }, WORLD);
    expect(anew.change(1, hangs)).toMatchObject({ elementId: "ada" });

    const second = { ...WORLD.nodes[0], id: "ada-2" };
    const two = { ...WORLD, nodes: [...WORLD.nodes, second] };
    const several = proposalChoices(entry, two);
    expect([several.asks(0), several.block(1)]).toEqual([true, "dependent"]);
    const settled = proposalChoices({ ...entry, candidateChoices: { 0: "ada-2" } }, two);
    expect(settled.change(1, hangs)).toMatchObject({ elementId: "ada-2" });
    // Nothing is left that hangs on it.
    expect(proposalChoices({ ...entry, dismissed: [0, 1] }, two).asks(0)).toBe(false);
    expect(proposalChoices({ ...entry, applied: [1] }, two).asks(0)).toBe(false);
  });

  it("names several of one name so that they can be told apart (F-N20s7-4)", () => {
    const ada = { x: 0, y: 0, type: "person" as const, name: "Ada" };
    const offered = (nodes: object[], timeline: FigureState["timeline"] = []) =>
      proposalChoices(
        { reply: answer([element("Ada"), moment("Der Markt")]), applied: [] },
        { edges: [], nodes: nodes as FigureState["nodes"], timeline },
      );
    const names = (index: number, ...world: Parameters<typeof offered>) =>
      offered(...world)
        .offer(index)
        ?.map(({ name }) => name);
    expect(
      names(0, [
        { ...ada, id: "a", label: "Wirtin", sub: "Führt den Krug" },
        { ...ada, id: "b", label: "Wirtin", sub: "x".repeat(200) },
        { ...ada, id: "c" },
        { ...ada, id: "d" },
      ]),
    ).toEqual([
      "Ada (Wirtin · Führt den Krug)",
      `Ada (Wirtin · ${"x".repeat(51)})`,
      "Ada · 1",
      "Ada · 2",
    ]);
    const title = "Der Markt";
    expect(
      names(
        1,
        [],
        [
          { id: "a", title, date: "3. Mai" },
          { id: "b", title, note: "Es regnet" },
        ],
      ),
    ).toEqual(["Der Markt (3. Mai)", "Der Markt (Es regnet)"]);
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

describe("adding to what is there fills only what is empty (T-346, D-838)", () => {
  const LONG = "Sie wartet am Fluss. ".repeat(75);
  const field = (id: string, key: string, value: string) => ({ id, key, value });
  const ROLE = "profile-field:ada:legacy:rolle";
  const proposed = (more: object): AssistantProposal => ({
    kind: "create_element",
    tempId: "new:entry:1",
    element: { type: "person", name: "Ada", ...more },
    into: { id: "ada" },
  });
  const readable = (payload: FigureState) => () =>
    decodeStoryWorldV1({ contract: "quiltor.story-world", version: 1, payload });
  const adding = (node: object, more: object) => {
    const world = {
      edges: [],
      timeline: [],
      nodes: [{ id: "ada", x: 0, y: 0, type: "person", name: "Ada", label: "", sub: "", ...node }],
    } as FigureState;
    const { state } = applyAssistantProposalsWithResult(world, [proposed(more)], (key) => key);
    expect(readable(state)).not.toThrow();
    return state.nodes[0];
  };

  it("knows a profile field by its id, whatever it is called (F-N20s7-1)", () => {
    const node = adding(
      { profile: { fields: [field(ROLE, "Rolle", "Wirtin")] } },
      { profile: { rolle: "Heldin", alter: "40" } },
    );
    expect(node.profile?.fields).toEqual([
      field(ROLE, "Rolle", "Wirtin"),
      field("profile-field:ada:legacy:alter", "profileAge", "40"),
    ]);
  });

  it("knows a profile field by its name and fills it where it is empty (F-N20s9-4)", () => {
    const own = [field("a", "alter", "39"), field("b", "Aussehen ", ""), field("c", "Hut", "rot")];
    const node = adding(
      { profile: { fields: own } },
      { profile: { alter: "40", aussehen: "groß", stimme: "x".repeat(5000) } },
    );
    expect(node.profile?.fields).toEqual([
      own[0],
      { ...own[1], value: "groß" },
      own[2],
      field("profile-field:ada:legacy:stimme", "profileVoice", "x".repeat(4000)),
    ]);
  });

  it("keeps notes and other names, and adds what is not there (F-N20s9-4)", () => {
    const own = { alias: "Die  Wirtin", source: "manual" as const };
    const more = {
      profile: { notes: "Von der KI" },
      aliases: [{ alias: "die wirtin" }, { alias: "Adele" }],
    };
    const kept = adding({ profile: { fields: [], notes: "Eigenes" }, aliases: [own] }, more);
    expect(kept.profile?.notes).toBe("Eigenes");
    expect(kept.aliases).toEqual([own, { alias: "Adele", source: "assistant" }]);
    expect(adding({}, more).profile?.notes).toBe("Von der KI");
  });

  it.each([
    ["Dr Brandt", "Dr. Brandt"],
    ["Anna-Lena", "Anna Lena"],
  ])("does not add %s a second time as %s (F-N20s10-2)", (there, proposed) => {
    const own = [{ alias: there, source: "manual" as const }];
    const node = adding({ aliases: own }, { aliases: [{ alias: proposed }, { alias: "?" }] });
    expect(node.aliases).toEqual(own);

    const made = applyAssistantProposalsWithResult(
      { nodes: [], edges: [], timeline: [] },
      [
        {
          kind: "create_element",
          tempId: "new:entry:1",
          element: {
            name: "Oda",
            aliases: [{ alias: there }, { alias: proposed }, { alias: "?" }],
          },
        },
      ],
      (key) => key,
    ).state;
    expect(made.nodes[0]?.aliases).toEqual([{ alias: there, source: "assistant" }]);
    expect(readable(made)).not.toThrow();
  });

  it("drops the references and marks of a note that changes (F-N20s10-3)", () => {
    const moment = {
      id: "fair",
      title: "Der Markt",
      note: "Ada wartet am Brunnen",
      noteReferences: [
        {
          id: "r1",
          target: { kind: "entity" as const, id: "ada" },
          from: 0,
          to: 3,
          surface: "Ada",
        },
      ],
      noteMarks: [{ kind: "bold" as const, from: 4, to: 10 }],
    };
    const state = applyAssistantProposalsWithResult(
      {
        nodes: [{ id: "ada", name: "Ada", x: 0, y: 0 }],
        edges: [],
        timeline: [moment],
      },
      [
        ticked(
          { nodes: [], edges: [], timeline: [moment] },
          {
            kind: "create_timeline_moment",
            tempId: "new:moment:entry:1",
            moment: { title: "Der Markt", note: "Es regnet stark" },
            into: { id: "fair" },
          },
          "note",
        ),
      ],
      (key) => key,
    ).state;
    expect(state.timeline?.[0]).toEqual({
      id: "fair",
      title: "Der Markt",
      note: "Es regnet stark",
    });
    expect(readable(state)).not.toThrow();
  });

  it("skips a death or a change that names no moment", () => {
    const state = {
      nodes: [
        { id: "ada", name: "Ada", x: 0, y: 0 },
        { id: "bo", name: "Bo", x: 0, y: 0 },
      ],
      edges: [{ id: "e", from: "ada", to: "bo" }],
      timeline: [],
    };
    const result = applyAssistantProposalsWithResult(
      state,
      [
        { kind: "mark_deceased", elementId: "ada", momentId: "" },
        { kind: "set_relationship_at_moment", relationshipId: "e", momentId: "", patch: {} },
      ],
      (key) => key,
    );
    expect(result.skipped.map((item) => item.reason)).toEqual(["missing_moment", "missing_moment"]);
  });

  it("cuts between characters, not through one", () => {
    const node = adding({}, { label: `${"a".repeat(159)}😀😀` });
    expect(node.label).toBe(`${"a".repeat(159)}😀`);
  });

  it("never cuts what the author wrote, only what the AI brings (F-N20s9-6)", () => {
    const own = { label: LONG, sub: LONG };
    expect(adding(own, { label: "x", sub: "y" })).toMatchObject(own);
    const filled = adding({}, { label: LONG, sub: LONG });
    expect([filled.label, filled.sub].map((text) => text?.length)).toEqual([160, 1000]);

    const at = (moment: object, more: object) =>
      applyAssistantProposalsWithResult(
        { nodes: [], edges: [], timeline: [{ id: "fair", title: "Der Markt", ...moment }] },
        [
          {
            kind: "create_timeline_moment",
            tempId: "new:moment:entry:1",
            moment: { title: "Der Markt", ...more },
            into: { id: "fair" },
          },
        ],
        (key) => key,
      ).state.timeline?.[0];
    const moment = { date: LONG, note: LONG };
    expect(at(moment, { date: "x", note: "y" })).toMatchObject(moment);
    const read = at({}, moment);
    expect([read?.date, read?.note].map((text) => text?.length)).toEqual([20, 1000]);
  });
});

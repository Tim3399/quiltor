// Accepting a proposal changes what its card shows, and replaces a written text only where the
// author chose that (T-707, D-850).
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import type { FigureState } from "../story-world";
import { AssistantProposalEditor } from "./AssistantProposalEditor";
import type { AssistantProposal } from "./model";
import { proposalChanges } from "./proposalChanges";
import {
  applyAssistantProposalsWithResult,
  overLimit,
  proposalLabel,
  proposedNames,
} from "./proposals";
import { ticked } from "./proposalTicks.testSupport";

afterEach(cleanup);
Element.prototype.scrollIntoView = vi.fn();

const t = (key: string) => key;
/** The last part of an entry's place: what it is about. */
const entryName = ({ place }: { place: string }) => place.split(":").at(-1);
const ODA = {
  id: "oda",
  x: 0,
  y: 0,
  name: "Oda Brandt",
  type: "person" as const,
  label: "",
  sub: "Meine Beschreibung",
  aliases: [{ alias: "Die Wirtin", source: "manual" as const }],
  profile: {
    fields: [{ id: "own", key: "Alter", value: "39" }],
    notes: "Meine Notiz",
    noteMarks: [{ from: 0, to: 4, kind: "bold" as const }],
  },
};
const WORLD: FigureState = {
  nodes: [ODA, { id: "inn", x: 0, y: 0, name: "Gasthaus", type: "ort" }],
  edges: [{ id: "e", from: "oda", to: "inn", label: "Wirtin" }],
  timeline: [{ id: "fair", title: "Der Markt" }],
};
const applied = (proposal: AssistantProposal, world = WORLD) =>
  applyAssistantProposalsWithResult(world, [proposal], t).state;
const changes = (proposal: AssistantProposal, world = WORLD) => proposalChanges(world, proposal, t);

describe("an update of an element (F-N20s11-1)", () => {
  const update = (patch: object, ...keys: string[]): AssistantProposal =>
    ticked(WORLD, { kind: "update_element", elementId: "oda", patch }, ...keys);
  const rewrite = {
    sub: "Wirtin",
    profile: { alter: "40", notes: "Führt das Gasthaus" },
  };

  it("keeps what is written and shows both beside each other", () => {
    expect(applied(update(rewrite)).nodes[0]).toEqual(ODA);
    expect(
      changes(update(rewrite)).map(({ place, before, after, choose }) => ({
        place,
        before,
        after,
        choose,
      })),
    ).toEqual([
      { place: "oda:sub", before: "Meine Beschreibung", after: "Wirtin", choose: true },
      { place: "oda:field:recommended:alter", before: "39", after: "40", choose: true },
      { place: "oda:notes", before: "Meine Notiz", after: "Führt das Gasthaus", choose: true },
    ]);
  });

  it("replaces what the author ticked and nothing else", () => {
    const [node] = applied(update(rewrite, "alter")).nodes;
    expect([node.sub, node.profile?.notes]).toEqual(["Meine Beschreibung", "Meine Notiz"]);
    // One field "Alter", under the id the author's has.
    expect(node.profile?.fields).toEqual([{ id: "own", key: "Alter", value: "40" }]);
  });

  it("never empties a field, and fills an empty one", () => {
    const [node] = applied(update({ sub: "", label: "Wirtin", profile: { notes: "" } })).nodes;
    expect([node.sub, node.label, node.profile?.notes]).toEqual([
      "Meine Beschreibung",
      "Wirtin",
      "Meine Notiz",
    ]);
  });

  it("adds other names and removes none (F-N20s11-2)", () => {
    const [node] = applied(update({ aliases: [{ alias: "Adele", source: "assistant" }] })).nodes;
    expect(node.aliases?.map((item) => item.alias)).toEqual(["Die Wirtin", "Adele"]);
    expect(applied(update({ aliases: [], name: "" })).nodes[0]).toEqual(ODA);
  });
});

it("keeps the reversed direction of a moment, and replaces its label on the tick (F-N20s11-4)", () => {
  const world: FigureState = {
    ...WORLD,
    edges: [
      {
        ...WORLD.edges[0],
        versions: [{ momentId: "fair", label: "Gast", active: true, from: "inn", to: "oda" }],
      },
    ],
  };
  const proposal: AssistantProposal = {
    kind: "set_relationship_at_moment",
    relationshipId: "e",
    momentId: "fair",
    patch: { label: "Verbündet" },
  };
  expect(applied(proposal, world).edges[0].versions?.[0]).toMatchObject({
    label: "Gast",
    from: "inn",
    to: "oda",
  });
  expect(changes(proposal, world)).toMatchObject([{ before: "Gast", choose: true }]);
  expect(applied(ticked(world, proposal, "label"), world).edges[0].versions?.[0]).toMatchObject({
    label: "Verbündet",
    from: "inn",
    to: "oda",
  });
});

it("names every field on the card of each kind", () => {
  const keys = (proposal: AssistantProposal) => changes(proposal).map(entryName);
  expect(
    keys({
      kind: "create_element",
      tempId: "new:1",
      element: { name: "Bo", sub: "Gast", profile: { notes: "n" } },
    }),
  ).toEqual(["type", "sub", "notes"]);
  expect(
    keys({ kind: "create_timeline_moment", tempId: "new:2", moment: { date: "Mai", note: "n" } }),
  ).toEqual(["date", "note"]);
  expect(
    keys({
      kind: "create_relationship",
      relationship: { from: "oda", to: "inn", label: "x", lineStyle: "dashed" },
    }),
  ).toEqual(["label", "directed", "lineStyle"]);
  expect(keys({ kind: "mark_deceased", elementId: "oda", momentId: "fair" })).toEqual(["death"]);
  expect(keys({ kind: "set_presence", elementId: "oda", placeId: "inn" })).toEqual([
    "place",
    "moment",
  ]);
  expect(keys({ kind: "arrange_elements", strategy: "grid" })).toEqual(["positions"]);
});

describe("the proposal editor", () => {
  const edit = (draft: AssistantProposal) => {
    const saved = vi.fn();
    let current = draft;
    const view = () => (
      <I18nProvider>
        <AssistantProposalEditor
          draft={current}
          figures={WORLD}
          insideSheet={false}
          onDraftChange={(next) => {
            current = next;
            rerender(view());
          }}
          onSave={saved}
          onClose={() => {}}
        />
      </I18nProvider>
    );
    const { rerender } = render(view());
    return saved;
  };
  /** As a keyboard does it: one character more each time, on what the field shows by then. */
  const type = (name: RegExp, text: string) => {
    const input = screen.getByRole<HTMLInputElement>("textbox", { name });
    for (const character of text)
      fireEvent.change(input, { target: { value: input.value + character } });
    return input;
  };
  const save = () => screen.getByRole("button", { name: /speichern|save/i });

  it("takes other names with spaces and commas as typed (F-N20s11-3)", () => {
    const saved = edit({ kind: "update_element", elementId: "oda", patch: {} });
    type(/Aliass|Alias/, "Dr. Brandt, Adele");
    fireEvent.click(save());
    expect(
      saved.mock.calls[0][0].patch.aliases.map((item: { alias: string }) => item.alias),
    ).toEqual(["Dr. Brandt", "Adele"]);
    expect(saved.mock.calls[0][0]).not.toHaveProperty("aliasText");
  });

  it("measures every other name on its own (F-707s1-5)", () => {
    const names = Array.from({ length: 16 }, (_, at) => ({
      alias: `Nebenname ${at}`,
      source: "assistant" as const,
    }));
    edit({ kind: "create_element", tempId: "new:1", element: { name: "Bo", aliases: names } });
    expect(save()).toBeEnabled();
    type(/Aliass|Alias/, `, ${"x".repeat(161)}`);
    expect(save()).toBeDisabled();
  });

  it("refuses a text over its limit at the field instead of cutting it (F-N20s11-5)", () => {
    edit({ kind: "create_timeline_moment", tempId: "new:2", moment: {} });
    type(/^(Datum|Date)$/, "im Spätsommer des dr");
    expect(save()).toBeEnabled();
    const input = type(/^(Datum|Date)$/, "i");
    expect(input).toHaveAccessibleDescription(/20/);
    expect(save()).toBeDisabled();
  });

  it("shows that a presence has no moment (F-N20s11-6)", () => {
    edit({ kind: "set_presence", elementId: "oda", placeId: "inn" });
    expect(screen.getByRole("combobox", { name: /Zeitpunkt|Moment/ }).textContent).toMatch(
      /ohne Zeitpunkt|no moment/,
    );
  });
});

describe("several proposals of one answer (T-707 F2)", () => {
  const empty: FigureState = {
    nodes: [{ id: "ada", x: 0, y: 0, name: "Ada", type: "person", sub: "" }],
    edges: [],
  };
  const sub = (text: string): AssistantProposal => ({
    kind: "update_element",
    elementId: "ada",
    patch: { sub: text },
  });

  it("names a new moment and place instead of their ids, a second one of a name too", () => {
    const proposals: AssistantProposal[] = [
      { kind: "create_timeline_moment", tempId: "new:moment:p", moment: { title: "Der Prozess" } },
      { kind: "create_element", tempId: "new:h", element: { name: "Hafen", type: "ort" } },
    ];
    const names = proposedNames(proposals);
    for (const again of ["", ":again"]) {
      const shown = JSON.stringify([
        proposalChanges(
          empty,
          {
            kind: "set_presence",
            elementId: "ada",
            placeId: `new:h${again}`,
            momentId: `new:moment:p${again}`,
          },
          t,
          { names },
        ),
        proposalChanges(
          empty,
          { kind: "mark_deceased", elementId: "ada", momentId: `new:moment:p${again}` },
          t,
          { names },
        ),
      ]);
      expect(shown).toContain("Der Prozess");
      expect(shown).toContain("Hafen");
      expect(shown).not.toContain("new:");
      expect(shown).not.toContain("proposalGone");
    }
  });

  it("heads a card of a deleted element with the word, not its id (F-707s2-7)", () => {
    expect(
      proposalLabel(
        { kind: "update_element", elementId: "n8f3", patch: {} },
        empty,
        (key, values) => (values ? `${key} ${values.name}` : key),
      ),
    ).toBe("updateElementLabel proposalGone");
  });

  it("changes nothing, and says so, where only different texts are left unticked", () => {
    const world = { ...empty, nodes: [{ ...(empty.nodes[0] as object), sub: "x" }] } as FigureState;
    expect(applyAssistantProposalsWithResult(world, [sub("y")], t).changed).toBe(false);
    expect(applyAssistantProposalsWithResult(world, [sub("y")], t).state.nodes[0]?.sub).toBe("x");
    expect(applyAssistantProposalsWithResult(empty, [sub("y")], t).changed).toBe(true);
  });

  it("makes no step of an unticked label of a relationship at a moment (F-707s2-6)", () => {
    const world: FigureState = {
      nodes: WORLD.nodes,
      edges: [
        {
          id: "e",
          from: "oda",
          to: "inn",
          versions: [
            { momentId: "fair", label: "Gast", active: true },
            { momentId: "later", label: "Wirtin", active: true },
          ],
        },
      ],
      timeline: [
        { id: "fair", title: "Der Markt" },
        { id: "later", title: "Danach" },
      ],
    };
    const result = applyAssistantProposalsWithResult(
      world,
      [
        {
          kind: "set_relationship_at_moment",
          relationshipId: "e",
          momentId: "fair",
          patch: { label: "Verbündet" },
        },
      ],
      t,
    );
    expect([result.changed, result.left, result.state]).toEqual([false, {}, world]);
  });
});

it("takes another name that differs in an umlaut's case or a space for the same (F-707s2-4)", () => {
  const known = [{ alias: "ältere Schwester", source: "manual" as const }];
  const world: FigureState = { nodes: [{ ...ODA, aliases: known }], edges: [] };
  const again = ["Ältere Schwester", "ältere\u00a0Schwester"].map((alias) => ({
    alias,
    source: "assistant" as const,
  }));
  expect(
    applied({ kind: "update_element", elementId: "oda", patch: { aliases: again } }, world).nodes[0]
      ?.aliases,
  ).toEqual(known);
  const made = applied({
    kind: "create_element",
    tempId: "new:o",
    element: { name: "Bo", aliases: [...known, ...again] },
  });
  expect(made.nodes.at(-1)?.aliases?.map((item) => item.alias)).toEqual(["ältere Schwester"]);
});

it("finds the author's recommended field in either language (F-707s1-6)", () => {
  const world: FigureState = {
    nodes: [
      {
        id: "ada",
        x: 0,
        y: 0,
        name: "Ada",
        profile: { fields: [{ id: "pf1", key: "Age", value: "39" }] },
      },
    ],
    edges: [],
  };
  const [node] = applied(
    { kind: "update_element", elementId: "ada", patch: { profile: { alter: "40" } } },
    world,
  ).nodes;
  expect(node?.profile?.fields).toEqual([{ id: "pf1", key: "Age", value: "39" }]);
});

it("tells the AI's text over a limit from the author's (F-707s1-3)", () => {
  const long = "x".repeat(21);
  const made: AssistantProposal = {
    kind: "create_timeline_moment",
    tempId: "new:m",
    moment: { date: long },
  };
  expect(overLimit(made)).toMatchObject({ authors: [], ai: [{ key: "date" }] });
  const edited = { ...made, moment: { date: `${long}y` } };
  expect(overLimit(made, edited)).toMatchObject({ authors: [{ key: "date" }], ai: [] });
  // Counted as it is cut: twenty signs outside the basic plane fit.
  expect(overLimit({ ...made, moment: { date: "😀".repeat(20) } }).ai).toEqual([]);
  expect(changes(made)).toMatchObject([{ field: "proposalDate", after: "x".repeat(20), cut: 20 }]);
});

it("names what a change at a moment does to existence, direction and line", () => {
  expect(
    changes({
      kind: "set_relationship_at_moment",
      relationshipId: "e",
      momentId: "fair",
      patch: { active: false, directed: true, lineStyle: "dashed", color: "gold" },
    }).map(entryName),
  ).toEqual(["active", "directed", "lineStyle", "color"]);
  // The old `style` of a stored proposal is shown as what it stores.
  expect(
    changes({
      kind: "create_relationship",
      relationship: { from: "oda", to: "inn", style: "gold" },
    }).map(entryName),
  ).toContain("color");
});

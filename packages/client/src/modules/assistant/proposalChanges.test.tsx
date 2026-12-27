// Accepting a proposal changes what its card shows, and replaces a written text only where the
// author chose that (T-707, D-850).
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import type { FigureState } from "../story-world";
import { AssistantProposalEditor } from "./AssistantProposalEditor";
import type { AssistantProposal } from "./model";
import { proposalChanges } from "./proposalChanges";
import { applyAssistantProposalsWithResult } from "./proposals";

afterEach(cleanup);
Element.prototype.scrollIntoView = vi.fn();

const t = (key: string) => key;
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
  const update = (patch: object, replace?: string[]): AssistantProposal => ({
    kind: "update_element",
    elementId: "oda",
    patch,
    replace,
  });
  const rewrite = {
    sub: "Wirtin",
    profile: { alter: "40", notes: "Führt das Gasthaus" },
  };

  it("keeps what is written and shows both beside each other", () => {
    expect(applied(update(rewrite)).nodes[0]).toEqual(ODA);
    expect(
      changes(update(rewrite)).map(({ key, before, after, choose }) => ({
        key,
        before,
        after,
        choose,
      })),
    ).toEqual([
      { key: "sub", before: "Meine Beschreibung", after: "Wirtin", choose: true },
      { key: "field:own", before: "39", after: "40", choose: true },
      { key: "notes", before: "Meine Notiz", after: "Führt das Gasthaus", choose: true },
    ]);
  });

  it("replaces what the author ticked and nothing else", () => {
    const [node] = applied(update(rewrite, ["field:own"])).nodes;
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
  expect(applied({ ...proposal, replace: ["label"] }, world).edges[0].versions?.[0]).toMatchObject({
    label: "Verbündet",
    from: "inn",
    to: "oda",
  });
});

it("names every field on the card of each kind", () => {
  const keys = (proposal: AssistantProposal) => changes(proposal).map((change) => change.key);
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

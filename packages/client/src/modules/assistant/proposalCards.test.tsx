// The card and the applying are one calculation: accepting carries out the entries shown, each
// only while its place holds the text it was shown with (T-707 F2, D-863).
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import type { FigureState } from "../story-world";
import { AssistantDrawer } from "./AssistantDrawer";
import { CHAPTERS, preferences } from "./AssistantDrawer.testSupport";
import type { AssistantProposal } from "./model";
import * as cards from "./proposalChanges";
import { applyAssistantProposalsWithResult, referredId } from "./proposals";

vi.mock("./proposalChanges", async (original) => {
  const actual = await original<typeof import("./proposalChanges")>();
  return { ...actual, proposalChanges: vi.fn(actual.proposalChanges) };
});

const ada = (sub = "", more: Partial<FigureState["nodes"][number]> = {}) => ({
  nodes: [{ id: "ada", x: 0, y: 0, name: "Ada", type: "person" as const, sub, ...more }],
  edges: [],
});
const update = (patch: object, elementId = "ada"): AssistantProposal => ({
  kind: "update_element",
  elementId,
  patch,
});

/** The drawer on a world of its own, which accepting changes as the application does. */
function open(
  world: FigureState,
  proposals: AssistantProposal[],
  { reply = {}, ...entry }: { reply?: object; [key: string]: unknown } = {},
) {
  preferences.set(
    "quiltor-assistant:world-1",
    JSON.stringify([
      {
        id: "entry",
        question: "Frage",
        applied: [],
        ...entry,
        reply: { ok: true, message: "Gut.", sources: [], proposals, ...reply },
      },
    ]),
  );
  const view = { figures: world };
  const onApply = vi.fn((...[sent, shown]: unknown[]) => {
    const result = applyAssistantProposalsWithResult(
      view.figures,
      sent as AssistantProposal[],
      (key) => key,
      shown as never,
    );
    view.figures = result.state;
    act(() => rerender(drawer()));
    return result;
  });
  const drawer = () => (
    <I18nProvider>
      <AssistantDrawer
        worldId="world-1"
        figures={view.figures}
        chapters={CHAPTERS}
        currentChapterId="c1"
        open
        onApply={onApply}
        onNavigate={() => {}}
        onBeforeSend={async () => {}}
        onClose={() => {}}
      />
    </I18nProvider>
  );
  const { rerender } = render(drawer());
  return {
    node: (id = "ada") => view.figures.nodes.find((node) => node.id === id),
    write: (next: FigureState) => {
      view.figures = next;
      rerender(drawer());
    },
  };
}

const card = (at: number) =>
  within(document.querySelectorAll<HTMLElement>(".assistant-proposal")[at] as HTMLElement);
const accept = (at: number) =>
  fireEvent.click(card(at).getByRole("button", { name: "Übernehmen" }));
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const tick = (at: number, field = "Beschreibung") =>
  fireEvent.click(card(at).getByRole("checkbox", { name: `Ersetzen: ${field}` }));
const shownBefore = (at: number) =>
  [
    ...(document.querySelectorAll(".assistant-proposal")[at] as HTMLElement).querySelectorAll(
      ".assistant-proposal-change-before",
    ),
  ].map((line) => line.textContent?.replace("Bisher:", "").trim());

beforeEach(() => {
  vi.mocked(cards.proposalChanges).mockClear();
});

describe("a tick holds for the text it was set against (F-707s2-1)", () => {
  const two = [update({ sub: "A" }), update({ sub: "B" })];

  it("shows the author's text on the second card too, also after the first is unticked", () => {
    const { node } = open(ada("T"), two);
    tick(0);
    expect(shownBefore(1)).toEqual(["T"]);
    tick(1);
    tick(0);
    expect(shownBefore(1)).toEqual(["T"]);
    press("Alle übernehmen");
    expect(node()?.sub).toBe("B");
  });

  it("names the text that goes when only the second of two ticked cards is accepted", () => {
    const { node } = open(ada("T"), two);
    tick(0);
    tick(1);
    expect(shownBefore(1)).toEqual(["T"]);
    accept(1);
    expect(node()?.sub).toBe("B");
  });

  it("leaves a text written where the card showed none", () => {
    const { node, write } = open(ada(), two);
    write(ada("Von mir"));
    expect(card(1).getByRole("checkbox")).not.toBeChecked();
    accept(1);
    expect(node()?.sub).toBe("Von mir");
  });

  it("does not carry a tick over to a text written after it", () => {
    const { node, write } = open(ada("T"), [update({ sub: "A" })]);
    tick(0);
    write(ada("Von mir"));
    expect(card(0).getByRole("checkbox")).not.toBeChecked();
    accept(0);
    expect(node()?.sub).toBe("Von mir");
  });

  it("leaves the description of the element a name means after another choice", () => {
    const world: FigureState = {
      nodes: [{ id: "oda", x: 0, y: 0, name: "Oda", type: "person", sub: "Mein Text" }],
      edges: [],
    };
    const { node } = open(
      world,
      [
        { kind: "create_element", tempId: "new:oda", element: { name: "Oda", sub: "Neu" } },
        update({ sub: "Andere" }, "new:oda"),
      ],
      {
        reply: { mode: "world_extraction" },
        claimStatuses: { 0: "objective_fact", 1: "objective_fact" },
        candidateChoices: { 0: "new" },
      },
    );
    tick(1);
    fireEvent.click(card(0).getByRole("button", { name: "Ignorieren" }));
    expect(shownBefore(1)).toEqual(["Mein Text"]);
    expect(card(1).getByRole("checkbox")).not.toBeChecked();
    accept(1);
    expect(node("oda")?.sub).toBe("Mein Text");
  });
});

describe("a card accepted out of the order does what it shows (F-707s2-2)", () => {
  it("names no text of another card as the one there is", () => {
    const { node } = open(ada(), [
      update({ sub: "Archivarin" }),
      update({ sub: "Leitet das Archiv", label: "Archiv" }),
    ]);
    expect(shownBefore(1)).toEqual([]);
    accept(1);
    expect([node()?.sub, node()?.label]).toEqual(["Leitet das Archiv", "Archiv"]);
  });

  it("lists every other name it would add", () => {
    const names = (...list: string[]) => ({
      aliases: list.map((alias) => ({ alias, source: "assistant" })),
    });
    const { node } = open(ada(), [update(names("Adele")), update(names("Adele", "Addi"))]);
    expect(card(1).getByText("Adele")).toBeVisible();
    expect(card(1).getByText("Addi")).toBeVisible();
    accept(1);
    expect(node()?.aliases?.map((item) => item.alias)).toEqual(["Adele", "Addi"]);
  });
});

it("shows what an update of a new element brings before it is classified (F-707s2-3)", () => {
  open(
    ada(),
    [
      { kind: "create_element", tempId: "new:oda", element: { name: "Oda", sub: "Wirtin" } },
      update({ label: "Köchin", sub: "Führt das Gasthaus" }, "new:oda"),
    ],
    { reply: { mode: "world_extraction" } },
  );
  expect(card(1).getByText("Köchin")).toBeVisible();
  expect(shownBefore(1)).toEqual(["Wirtin"]);
  expect(
    card(1).getByText("Bezieht sich auf den Vorschlag „Oda“, der noch nicht übernommen ist."),
  ).toBeVisible();
});

describe("several at once (D-863)", () => {
  const both = [update({ sub: "Archivarin" }), update({ sub: "Leitet das Archiv" })];

  it("leaves open what meets a text the card before has just written, and says so", () => {
    const { node } = open(ada(), both);
    press("Alle übernehmen");
    expect(node()?.sub).toBe("Archivarin");
    expect(screen.getByText(/^Noch offen: 1 Eintrag\./)).toBeVisible();
    expect(shownBefore(1)).toEqual(["Archivarin"]);
    expect(card(1).getByRole("checkbox")).not.toBeChecked();
    expect(card(0).getByRole("button", { name: "Übernommen" })).toBeDisabled();
    tick(1);
    accept(1);
    expect(node()?.sub).toBe("Leitet das Archiv");
    expect(screen.queryByText(/^Noch offen/)).not.toBeInTheDocument();
  });

  it("counts the entries of every card it left, and forgets those that are ignored", () => {
    const two = (sub: string, label: string) => update({ sub, label });
    const { write, node } = open(ada(), [two("A", "B"), two("C", "D")]);
    press("Alle übernehmen");
    expect(screen.getByText(/^Noch offen: 2 Einträge\./)).toBeVisible();
    write(ada("A"));
    expect(node()?.sub).toBe("A");
    fireEvent.click(card(1).getByRole("button", { name: "Ignorieren" }));
    expect(screen.queryByText(/^Noch offen/)).not.toBeInTheDocument();
  });

  it("counts the other card that is left once one of two is accepted", () => {
    open(ada(), [update({ sub: "A" }), update({ sub: "B" }), update({ sub: "C" })]);
    press("Alle übernehmen");
    expect(screen.getByText(/^Noch offen: 2 Einträge\./)).toBeVisible();
    accept(1);
    expect(screen.getByText(/^Noch offen: 1 Eintrag\./)).toBeVisible();
  });

  it("says after a reload what is still open", () => {
    open(ada(), both);
    press("Alle übernehmen");
    cleanup();
    render(
      <I18nProvider>
        <AssistantDrawer
          worldId="world-1"
          figures={ada("Archivarin")}
          chapters={CHAPTERS}
          currentChapterId="c1"
          open
          onApply={() => ({ appliedIndices: [], skipped: [] })}
          onNavigate={() => {}}
          onBeforeSend={async () => {}}
          onClose={() => {}}
        />
      </I18nProvider>,
    );
    expect(screen.getByText(/^Noch offen: 1 Eintrag\./)).toBeVisible();
  });

  it("gives the card a package left its own buttons", () => {
    const { node } = open(ada(), both, {
      reply: { proposalGroup: { id: "p", proposalIndexes: [0, 1] } },
    });
    expect(card(1).queryByRole("button", { name: "Ignorieren" })).not.toBeInTheDocument();
    press("Alle übernehmen");
    expect(card(1).getByRole("button", { name: "Bearbeiten" })).toBeEnabled();
    expect(card(1).getByRole("button", { name: "Übernehmen" })).toBeEnabled();
    fireEvent.click(card(1).getByRole("button", { name: "Ignorieren" }));
    expect(screen.queryByText(/^Noch offen/)).not.toBeInTheDocument();
    expect(node()?.sub).toBe("Archivarin");
  });

  it("opens a package of which nothing was applied once a card of it is left", () => {
    open(ada(), [update({ sub: "A" }), update({ sub: "B" }), update({ sub: "C" })], {
      reply: { proposalGroup: { id: "p", proposalIndexes: [1, 2] } },
    });
    press("Alle übernehmen");
    expect(card(1).getByRole("button", { name: "Ignorieren" })).toBeEnabled();
    expect(card(2).getByRole("button", { name: "Übernehmen" })).toBeEnabled();
  });

  it("does the same for a group", () => {
    const { node } = open(ada(), both, {
      reply: { proposalGroups: [{ id: "updates", proposalIndexes: [0, 1] }] },
    });
    press("Gruppe übernehmen");
    expect(node()?.sub).toBe("Archivarin");
    expect(screen.getByText(/^Noch offen: 1 Eintrag\./)).toBeVisible();
  });
});

describe("the cards are worked out only when something they rest on changes (F-707s2-5)", () => {
  it("not again for a key typed in the question field", () => {
    open(ada(), [update({ sub: "A" })]);
    const count = vi.mocked(cards.proposalChanges).mock.calls.length;
    expect(count).toBeGreaterThan(0);
    fireEvent.change(
      screen.getByPlaceholderText("Figur anlegen, Beziehung ändern, Timeline prüfen …"),
      { target: { value: "noch eine Frage" } },
    );
    expect(vi.mocked(cards.proposalChanges).mock.calls.length).toBe(count);
  });

  it("not at all where nothing is open", () => {
    open(ada(), [update({ sub: "A" })], { applied: [0] });
    expect(cards.proposalChanges).not.toHaveBeenCalled();
  });
});

describe("an entry without a tick holds for what was there too (F-707s4-1)", () => {
  const world: FigureState = {
    ...ada(),
    timeline: [
      { id: "m1", title: "Erster Tag" },
      { id: "m2", title: "Zweiter Tag" },
    ],
  };

  it("leaves a death at the moment an earlier card just wrote", () => {
    const dies = (momentId: string): AssistantProposal => ({
      kind: "mark_deceased",
      elementId: "ada",
      momentId,
    });
    const { node } = open(world, [dies("m1"), dies("m2")]);
    press("Alle übernehmen");
    expect(node()?.diedMomentId).toBe("m1");
    expect(screen.getByText(/^Noch offen: 1 Eintrag\./)).toBeVisible();
  });
});

it("accepts a new element and its update through the cards (F-707s4-3)", () => {
  const { node } = open(
    ada(),
    [
      { kind: "create_element", tempId: "new:oda", element: { name: "Oda", sub: "Wirtin" } },
      update({ label: "Köchin", sub: "Führt das Gasthaus" }, "new:oda"),
    ],
    {
      reply: { mode: "world_extraction" },
      claimStatuses: { 0: "objective_fact", 1: "objective_fact" },
    },
  );
  tick(1);
  press("Alle übernehmen");
  expect(node(referredId("new:oda"))).toMatchObject({
    name: "Oda",
    label: "Köchin",
    sub: "Führt das Gasthaus",
  });
  expect(screen.queryByText(/^Noch offen/)).not.toBeInTheDocument();
});

it("hands each card to its own proposal where a choice alone settles one (F-707s4-6)", () => {
  const { node } = open(
    ada("", { sub: "" }),
    [
      { kind: "create_element", tempId: "new:ada", element: { name: "Ada" } },
      update({ label: "Archiv" }),
    ],
    {
      reply: { mode: "world_extraction" },
      claimStatuses: { 0: "objective_fact", 1: "objective_fact" },
      candidateChoices: { 0: "ada" },
    },
  );
  press("Alle übernehmen");
  expect(node()?.label).toBe("Archiv");
  expect(screen.queryByText(/^Noch offen/)).not.toBeInTheDocument();
});

describe("a cut text says so (F-707s3-6)", () => {
  const word = /^Gekürzt auf \d+ Zeichen\.$/;

  it("where the cut falls on a space", () => {
    open(ada(), [update({ label: "abc ".repeat(50) })]);
    expect(card(0).getByText(word)).toBeVisible();
  });

  it("for the name and another name of a new element", () => {
    open(ada(), [
      {
        kind: "create_element",
        tempId: "new:o",
        element: {
          name: "n".repeat(170),
          aliases: [
            { alias: "a".repeat(170), source: "assistant" },
            { alias: "Addi", source: "assistant" },
          ],
        },
      },
    ]);
    expect(card(0).getAllByText(word)).toHaveLength(2);
  });
});

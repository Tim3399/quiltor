import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApplicationGatewayError } from "../../platform";
import { api, preferences, reply, setup } from "./AssistantDrawer.testSupport";
import type { AssistantEntry } from "./conversationTypes";
import type { AssistantProposal, AssistantReply } from "./model";
import { applyAssistantProposalsWithResult } from "./proposals";

// Going on from the finished parts of a world update (T-346).

const WORLD = "world-resume";
const KEY = `quiltor-assistant:${WORLD}`;
const MISSING = "Nicht alles wurde gelesen.";
const GO_ON = "Weiter ab Teil 2";
const PARTIAL = /^2 Vorschläge vorbereitet, aber nicht alles wurde gelesen/;

const create = (name: string): AssistantProposal => ({
  kind: "create_element",
  tempId: `new:${name}`,
  element: { name, type: "person" },
});

function extraction(names: string[], complete: boolean): AssistantReply {
  const proposals = names.map(create);
  return reply({
    mode: "world_extraction",
    message: `${names.length} Namen`,
    proposals,
    proposalEnvelopes: proposals.map((proposal) => ({ proposal, evidence: [] })),
    extraction: {
      chapterIds: ["c1", "c2"],
      chapterCount: 2,
      groupCount: 2,
      ...(complete
        ? {}
        : {
            complete: false as const,
            missing: [
              {
                chapterId: "c2",
                chapterTitle: "Am Fluss",
                scope: "chapter" as const,
                reason: "timeout" as const,
              },
            ],
          }),
    },
  });
}

const stored = (): AssistantEntry[] => JSON.parse(preferences.get(KEY) || "[]");
const goOn = () => fireEvent.click(screen.getByRole("button", { name: GO_ON }));

/** A world update of all chapters that ended with this reply. */
async function updated(first: AssistantReply) {
  vi.mocked(api.chat).mockResolvedValueOnce(first);
  setup(WORLD);
  await screen.findByText("Was soll ich in der Welt nachtragen?");
  fireEvent.click(screen.getByRole("button", { name: "Welt aktualisieren" }));
  await screen.findByRole("button", { name: GO_ON });
}

describe("going on from part k", () => {
  const partial = { ...extraction(["Ada", "Bela"], false), resume: { jobId: "job-1", part: 2 } };

  beforeEach(() => preferences.remove(KEY));

  it("names the ended job and puts the whole reply in the place of the partial one", async () => {
    await updated(partial);
    vi.mocked(api.chat).mockResolvedValueOnce(extraction(["Ada", "Bela", "Cora"], true));
    goOn();
    expect(await screen.findByText("3 Namen")).toBeVisible();
    const [first, second] = vi.mocked(api.chat).mock.calls;
    expect(first[4]?.resumeFrom).toBeUndefined();
    expect(second[4]).toMatchObject({ resumeFrom: "job-1", mode: "world_extraction" });
    // The same chapters, and a request of its own.
    expect(second[3]).toEqual(first[3]);
    expect(second[5]).not.toBe(first[5]);
    expect(screen.queryByText(MISSING)).toBeNull();
    expect(stored()).toHaveLength(1);
    expect(stored()[0].resume).toBeUndefined();
    expect(stored()[0].before).toBeUndefined();
  });

  it("brings the partial reply back when the run fails, and goes on from the newer job", async () => {
    await updated(partial);
    vi.mocked(api.chat).mockRejectedValueOnce(
      new ApplicationGatewayError("Assistant request failed.", "unavailable", {
        params: {
          engineError: { code: "client_unavailable" },
          resume: { jobId: "job-2", part: 5 },
        },
      }),
    );
    goOn();
    // One button, at the error; the notice above the proposals has none beside it.
    const again = await screen.findByRole("button", { name: "Weiter ab Teil 5" });
    expect(screen.getByText(PARTIAL)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Erneut versuchen" })).toBeNull();
    // Error and notice give the same advice (F-N20s1-4).
    expect(screen.getAllByText(/„Weiter ab Teil 5“ behält/)).toHaveLength(2);
    expect(screen.queryByText(/starte „Welt aktualisieren“/)).toBeNull();
    vi.mocked(api.chat).mockResolvedValueOnce(extraction(["Ada"], true));
    fireEvent.click(again);
    await screen.findByText("1 Namen");
    expect(vi.mocked(api.chat).mock.calls[2][4]?.resumeFrom).toBe("job-2");
  });

  const outdated = () =>
    reply({
      message: "veraltet",
      staleContext: {
        changedDocuments: ["manuscript"],
        expectedRevisions: {},
        currentRevisions: {},
      },
    });
  const less = () => ({ ...extraction(["Dora"], false), resume: { jobId: "job-2", part: 3 } });
  const failure = () => new ApplicationGatewayError("Assistant request failed.", "unavailable");

  /** Opens the world with this one entry in its conversation. */
  function opened(entry: Partial<AssistantEntry>) {
    cleanup();
    preferences.set(
      KEY,
      JSON.stringify([
        { id: "entry", question: "Aktualisiere", mode: "world_extraction", applied: [], ...entry },
      ]),
    );
    return setup(WORLD);
  }

  it("gives the partial reply back with the author's work when the text changed", async () => {
    opened({
      reply: extraction(["Ada", "Bela"], false),
      resume: { jobId: "job-1", part: 2 },
      dismissed: [1],
      claimStatuses: { 0: "objective_fact", 1: "unresolved" },
    });
    vi.mocked(api.chat).mockResolvedValueOnce(outdated());
    await screen.findByRole("button", { name: GO_ON });
    goOn();
    expect(await screen.findByText(/^Während die KI las.*von vorher wieder da/)).toBeVisible();
    expect(screen.getByText(PARTIAL)).toBeVisible();
    expect(screen.getAllByRole("button", { name: GO_ON })).toHaveLength(1);
    expect(stored()).toHaveLength(1);
    expect(stored()[0]).toMatchObject({
      dismissed: [1],
      claimStatuses: { 0: "objective_fact", 1: "unresolved" },
      resume: { jobId: "job-1", part: 2 },
    });
    expect(stored()[0].before).toBeUndefined();
  });

  it("puts a smaller partial answer below the reply it does not replace", async () => {
    await updated(partial);
    vi.mocked(api.chat).mockResolvedValueOnce(less());
    goOn();
    await waitFor(() => expect(stored()).toHaveLength(2));
    const [earlier, later] = stored();
    expect(earlier.reply?.proposals).toHaveLength(2);
    expect([earlier.error, earlier.resume, earlier.before]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(later).toMatchObject({ follows: earlier.id, resume: { jobId: "job-2", part: 3 } });
    expect(screen.getByText(/^Neuer Durchgang/)).toBeVisible();
    // Only the newer run is gone on from.
    expect(screen.getAllByRole("button", { name: /^Weiter ab Teil/ })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Weiter ab Teil 3" })).toBeVisible();
  });

  it.each<[string, Partial<AssistantEntry>]>([
    ["applied one", { applied: [0] }],
    ["dismissed one", { dismissed: [0] }],
    ["edited one", { proposalEdits: { 0: create("Adele") } }],
    ["classified one", { claimStatuses: { 0: "objective_fact" } }],
    ["chose for one", { candidateChoices: { 0: "new" } }],
  ])("keeps the earlier reply below a complete answer once the author %s", async (_, work) => {
    // After an error the button stands there also when a proposal was applied.
    const resume = work.applied ? undefined : { jobId: "job-1", part: 2 };
    opened({ reply: extraction(["Ada", "Bela"], false), error: "Aus", resume, ...work });
    // Fewer on purpose: complete and small must not take the place either.
    vi.mocked(api.chat).mockResolvedValueOnce(extraction(["Cora"], true));
    fireEvent.click(
      await screen.findByRole("button", { name: resume ? GO_ON : "Erneut versuchen" }),
    );
    await waitFor(() => expect(stored()).toHaveLength(2));
    const [earlier, later] = stored();
    expect(earlier).toMatchObject(JSON.parse(JSON.stringify(work)));
    expect(earlier.reply?.proposals.map((item) => "element" in item && item.element.name)).toEqual([
      "Ada",
      "Bela",
    ]);
    expect(earlier.error).toBeUndefined();
    expect(later).toMatchObject({
      applied: [],
      dismissed: [],
      proposalEdits: {},
      claimStatuses: { 0: "unresolved" },
    });
    expect(later.candidateChoices).toBeUndefined();
    expect(later.reply?.proposals).toHaveLength(1);
  });

  it.each([
    ["outdated", outdated, 1],
    ["smaller", less, 2],
    ["complete", () => extraction(["Cora", "Bela", "Ada"], true), 2],
  ])(
    "loses nothing when an applied reply is tried again and the answer is %s (F-N20s2-1)",
    async (_, answer, count) => {
      const { onApply } = opened({
        reply: extraction(["Ada", "Bela"], false),
        resume: { jobId: "job-1", part: 2 },
        claimStatuses: { 0: "objective_fact", 1: "objective_fact" },
        proposalEdits: { 1: create("Belinda") },
      });
      vi.mocked(api.chat).mockRejectedValueOnce(failure()).mockResolvedValueOnce(answer());
      await screen.findByRole("button", { name: GO_ON });
      goOn();
      await screen.findByRole("button", { name: GO_ON });
      fireEvent.click(screen.getAllByRole("button", { name: "Übernehmen" })[0]);
      expect(onApply).toHaveBeenCalledTimes(1);
      fireEvent.click(await screen.findByRole("button", { name: "Erneut versuchen" }));
      await waitFor(() => expect(api.chat).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(stored()[0].reply).toBeDefined());
      expect(stored()).toHaveLength(count);
      const [earlier, later] = stored();
      expect(earlier).toMatchObject({ applied: [0], proposalEdits: { 1: create("Belinda") } });
      expect(earlier.reply?.proposals).toHaveLength(2);
      if (later) expect(later).toMatchObject({ applied: [], proposalEdits: {} });
      expect(onApply).toHaveBeenCalledTimes(1);
    },
  );

  it("waits for the job of such a try after a reload", async () => {
    opened({ reply: extraction(["Ada", "Bela"], false), applied: [0], error: "Aus" });
    vi.mocked(api.chat).mockImplementationOnce(() => new Promise(() => {}));
    fireEvent.click(await screen.findByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(api.chat).toHaveBeenCalledTimes(1));
    const [entry] = stored();
    expect(entry.reply).toBeUndefined();
    vi.mocked(api.wait).mockResolvedValueOnce(extraction(["Cora"], true));
    opened({ ...entry, jobId: "job-2" });
    await waitFor(() => expect(stored()).toHaveLength(2));
    expect(stored()[0]).toMatchObject({ applied: [0] });
    expect(stored()[0].reply?.proposals).toHaveLength(2);
  });

  it("makes one element of the same proposal in both replies", async () => {
    const both = extraction(["Cora", "Bela", "ada "], true);
    both.proposals.push({
      kind: "update_element",
      elementId: "new:Bela",
      patch: { label: "Wirt" },
    });
    opened({
      reply: extraction(["Ada", "Bela"], false),
      resume: { jobId: "job-1", part: 2 },
      dismissed: [0],
    });
    vi.mocked(api.chat).mockResolvedValueOnce(both);
    await screen.findByRole("button", { name: GO_ON });
    goOn();
    await waitFor(() => expect(stored()).toHaveLength(2));
    const [first, second] = stored().map((entry) => entry.reply?.proposals ?? []);
    const empty = { nodes: [], edges: [], timeline: [] };
    const names = (proposals: AssistantProposal[]) =>
      applyAssistantProposalsWithResult(
        applyAssistantProposalsWithResult(empty, first, (key) => key).state,
        proposals,
        (key) => key,
      );
    const { state, appliedIndices } = names(second);
    expect(state.nodes.map((node) => node.name)).toEqual(["Ada", "Bela", "Cora"]);
    // What hangs on it reaches the one that is there.
    expect(state.nodes[1].label).toBe("Wirt");
    expect(appliedIndices).toHaveLength(4);
  });

  it.each([
    ["manuscript", GO_ON, { jobId: "job-1", part: 2 }],
    // With another world no part fits any more.
    ["figures", "Erneut versuchen", undefined],
  ])(
    "after a first run without a reply, an answer outdated by the %s keeps what still fits",
    async (document, button, resume) => {
      opened({ error: "Aus", resume: { jobId: "job-1", part: 2 } });
      const answer = outdated();
      if (answer.staleContext) answer.staleContext.changedDocuments = [document];
      vi.mocked(api.chat).mockResolvedValueOnce(answer);
      await screen.findByRole("button", { name: GO_ON });
      goOn();
      expect(await screen.findByText(/^Während die KI las/)).toBeVisible();
      expect(screen.getByText(/^Während die KI las/)).not.toHaveTextContent("wieder da");
      expect(screen.getByRole("button", { name: button })).toBeVisible();
      expect(stored()[0].resume).toEqual(resume);
      expect(stored()[0].reply).toBeUndefined();
    },
  );

  it.each([
    ["outdated", outdated],
    ["smaller", less],
  ])("gives it back as well when the %s answer comes after a reload", async (_, answer) => {
    preferences.set(
      KEY,
      JSON.stringify([
        {
          id: "entry",
          question: "Aktualisiere",
          mode: "world_extraction",
          applied: [],
          dismissed: [1],
          jobId: "job-2",
          before: extraction(["Ada", "Bela"], false),
          resume: { jobId: "job-1", part: 2 },
        },
      ]),
    );
    vi.mocked(api.wait).mockResolvedValueOnce(answer());
    setup(WORLD);
    expect(await screen.findByText(PARTIAL)).toBeVisible();
    expect(stored()[0].jobId).toBeUndefined();
    expect(stored()[0].dismissed).toEqual([1]);
    expect(stored()[0].reply?.proposals).toHaveLength(2);
  });

  it("takes a partial answer that brings as much as before", async () => {
    await updated(partial);
    vi.mocked(api.chat).mockResolvedValueOnce(extraction(["Ada", "Dora"], false));
    goOn();
    await waitFor(() => expect(stored()[0].reply?.proposals).toHaveLength(2));
    expect(stored()[0].reply?.proposals[1]).toMatchObject({ element: { name: "Dora" } });
    expect(stored()[0].error).toBeUndefined();
  });

  it("brings it back after a cancel and still goes on from the first job", async () => {
    await updated(partial);
    vi.mocked(api.chat).mockImplementationOnce(
      (_question, _history, signal) =>
        new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(new DOMException("x", "AbortError")));
        }),
    );
    goOn();
    await waitFor(() => expect(api.chat).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(PARTIAL)).toBeNull();
    // A reload now waits for the job again: the entry counts as open.
    expect(stored()[0].reply).toBeUndefined();
    await act(async () => fireEvent.click(screen.getByLabelText("Anfrage abbrechen")));
    expect(await screen.findByText(PARTIAL)).toBeVisible();
    expect(stored()[0].resume).toMatchObject({ jobId: "job-1", part: 2 });
  });

  it("offers it no more once a proposal was applied", async () => {
    preferences.set(
      KEY,
      JSON.stringify([
        {
          id: "entry",
          question: "Aktualisiere",
          mode: "world_extraction",
          applied: [0],
          reply: extraction(["Ada", "Bela"], false),
          resume: { jobId: "job-1", part: 2 },
        },
      ]),
    );
    setup(WORLD);
    expect(await screen.findByText(PARTIAL)).toBeVisible();
    expect(screen.queryByRole("button", { name: GO_ON })).toBeNull();
    expect(screen.getByText(/starte „Welt aktualisieren“/)).toBeVisible();
  });
});

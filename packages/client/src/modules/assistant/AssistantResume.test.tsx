import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApplicationGatewayError } from "../../platform";
import { api, preferences, reply, setup } from "./AssistantDrawer.testSupport";
import type { AssistantEntry } from "./conversationTypes";
import type { AssistantProposal, AssistantReply } from "./model";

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

  it("keeps what the author did with the proposals that stand unchanged", async () => {
    await updated(partial);
    const [entry] = stored();
    entry.dismissed = [0, 1];
    entry.claimStatuses = { 0: "objective_fact", 1: "narrator_claim" };
    preferences.set(KEY, JSON.stringify([entry]));
    cleanup();
    setup(WORLD);
    vi.mocked(api.chat).mockResolvedValueOnce(extraction(["Ada", "Dora", "Cora"], true));
    await screen.findByRole("button", { name: GO_ON });
    goOn();
    await screen.findByText("3 Namen");
    expect(stored()[0].dismissed).toEqual([0]);
    expect(stored()[0].claimStatuses).toEqual({
      0: "objective_fact",
      1: "unresolved",
      2: "unresolved",
    });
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

  it.each([
    ["the world changed meanwhile", outdated, /^Während die KI las/, "job-1", 2],
    [
      "it ends partial with fewer proposals",
      less,
      /^Dieser Durchgang kam nicht zu Ende/,
      "job-2",
      3,
    ],
  ])(
    "gives the partial reply back with the author's work when %s",
    async (_, answer, words, jobId, part) => {
      await updated(partial);
      const [entry] = stored();
      entry.dismissed = [1];
      entry.claimStatuses = { 0: "objective_fact", 1: "unresolved" };
      preferences.set(KEY, JSON.stringify([entry]));
      cleanup();
      setup(WORLD);
      vi.mocked(api.chat).mockResolvedValueOnce(answer());
      await screen.findByRole("button", { name: GO_ON });
      goOn();
      expect(await screen.findByText(words)).toBeVisible();
      expect(screen.getByText(PARTIAL)).toBeVisible();
      expect(screen.getAllByRole("button", { name: `Weiter ab Teil ${part}` })).toHaveLength(1);
      expect(stored()[0]).toMatchObject({
        dismissed: [1],
        claimStatuses: { 0: "objective_fact", 1: "unresolved" },
        resume: { jobId, part },
      });
      expect(stored()[0].before).toBeUndefined();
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

import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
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

const create = (name: string, index = 0): AssistantProposal => ({
  kind: "create_element",
  tempId: `new:${index + 1}`,
  element: { name, type: "person" },
});

/** The model numbers the elements of every answer anew. */
function extraction(names: string[], complete: boolean): AssistantReply {
  const proposals = names.map((name, index) => create(name, index));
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

const partial = () => ({
  ...extraction(["Ada", "Bela"], false),
  resume: { jobId: "job-1", part: 2 },
});
const less = () => ({ ...extraction(["Dora"], false), resume: { jobId: "job-2", part: 3 } });
const complete = () => extraction(["Cora", "Ada", "Bela"], true);
const outdated = (document = "manuscript") =>
  reply({
    message: "veraltet",
    staleContext: { changedDocuments: [document], expectedRevisions: {}, currentRevisions: {} },
  });
const failure = (code = "unavailable", params = {}) =>
  new ApplicationGatewayError("Assistant request failed.", code, { params });

const { resume: RESUME, ...PARTIAL_REPLY } = partial();
/** An answered extraction with every mark an author can leave. */
const ANSWERED: AssistantEntry = {
  id: "entry",
  question: "Aktualisiere",
  mode: "world_extraction",
  reply: PARTIAL_REPLY,
  resume: RESUME,
  applied: [],
  dismissed: [1],
  proposalEdits: { 0: create("Adele") },
  claimStatuses: { 0: "objective_fact", 1: "unresolved" },
  candidateChoices: { 0: "new" },
  proposalErrors: { 0: "missing_element" },
};
const OTHER: AssistantEntry = {
  id: "other",
  question: "Wer ist Ada?",
  applied: [],
  reply: reply(),
};

/** Opens the world with these entries in its conversation. */
function opened(...entries: AssistantEntry[]) {
  cleanup();
  preferences.set(KEY, JSON.stringify(entries));
  return setup(WORLD);
}
const names = (entry: AssistantEntry) =>
  entry.reply?.proposals.map((item) => "element" in item && item.element.name);
const plain = <T,>(value: T): T => JSON.parse(JSON.stringify(value));

describe("asking an answered extraction again (T-346, D-838)", () => {
  beforeEach(() => preferences.remove(KEY));

  const ways: [string, AssistantEntry, () => void][] = [
    ["going on", ANSWERED, () => fireEvent.click(screen.getByRole("button", { name: GO_ON }))],
    [
      "trying again",
      { ...ANSWERED, applied: [0], error: "Aus" },
      () => fireEvent.click(screen.getByRole("button", { name: "Erneut versuchen" })),
    ],
    ["a reload during the wait", ANSWERED, () => {}],
  ];
  const answers: [string, () => AssistantReply][] = [
    ["complete", complete],
    ["smaller", less],
    ["outdated", outdated],
  ];
  it.each(
    ways.flatMap(([way, entry, ask]) =>
      answers.map(([kind, answer]) => [way, kind, entry, ask, answer] as const),
    ),
  )(
    "%s with a %s answer changes nothing in the earlier entry",
    async (way, kind, entry, ask, answer) => {
      vi.mocked(api.chat).mockResolvedValueOnce(answer());
      vi.mocked(api.wait).mockResolvedValueOnce(answer());
      const waiting: AssistantEntry[] =
        way === "a reload during the wait"
          ? [
              {
                id: "later",
                follows: "entry",
                question: entry.question,
                mode: entry.mode,
                applied: [],
                jobId: "job-2",
                resume: RESUME,
              },
            ]
          : [];
      opened(entry, ...waiting, OTHER);
      await screen.findByText("Wer ist Ada?");
      ask();
      await waitFor(() => {
        expect(stored()).toHaveLength(3);
        expect(stored()[1].reply || stored()[1].error).toBeDefined();
      });
      const [earlier, later, other] = stored();
      expect(earlier).toEqual(plain(entry));
      expect(other.id).toBe("other");
      expect(later).toMatchObject({ follows: "entry", applied: [] });
      expect(later.jobId).toBeUndefined();
      if (kind === "outdated") {
        expect(later.reply).toBeUndefined();
        expect(screen.getByText(/^Während die KI las/)).toBeVisible();
        // The world had changed when a proposal was applied: nothing to go on from then.
        expect(later.resume).toEqual(way === "trying again" ? undefined : RESUME);
        return;
      }
      expect(names(later)).toEqual(names({ ...entry, reply: answer() }));
      expect(later.claimStatuses?.[0]).toBe("unresolved");
      expect(later.resume?.jobId).toBe(kind === "smaller" ? "job-2" : undefined);
      expect(screen.getByText(/^Neuer Durchgang/)).toBeVisible();
      expect(screen.queryByRole("button", { name: GO_ON })).toBeNull();
    },
  );

  it("asks for the same chapters with a key of its own and names the ended job", async () => {
    vi.mocked(api.chat).mockResolvedValueOnce(partial()).mockResolvedValueOnce(complete());
    setup(WORLD);
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    fireEvent.click(screen.getByRole("button", { name: "Welt aktualisieren" }));
    await screen.findByRole("button", { name: GO_ON });
    goOn();
    await screen.findByText("3 Namen");
    const [first, second] = vi.mocked(api.chat).mock.calls;
    expect(first[4]?.resumeFrom).toBeUndefined();
    expect(second[4]).toMatchObject({ resumeFrom: "job-1", mode: "world_extraction" });
    expect(second[3]).toEqual(first[3]);
    expect(second[5]).not.toBe(first[5]);
  });

  it("puts a third answer below the second, and both stay as they are", async () => {
    vi.mocked(api.chat).mockResolvedValueOnce(less()).mockResolvedValueOnce(complete());
    opened(ANSWERED, OTHER);
    await screen.findByRole("button", { name: GO_ON });
    goOn();
    fireEvent.click(await screen.findByRole("button", { name: "Weiter ab Teil 3" }));
    const second = stored()[1];
    await screen.findByText("3 Namen");
    const [first, again, third, other] = stored();
    expect([first, again]).toEqual([plain(ANSWERED), second]);
    expect(third.follows).toBe(second.id);
    expect(other.id).toBe("other");
    expect(vi.mocked(api.chat).mock.calls[1][4]?.resumeFrom).toBe("job-2");
    // The model gives each answer the same ids; here each has its own.
    const ids = [first, again, third].map((entry) => {
      const [proposal] = entry.reply?.proposals ?? [];
      return "tempId" in proposal && proposal.tempId;
    });
    expect(new Set(ids).size).toBe(3);
  });

  it("two pages that wait for one job hold the same ids (F-N20s3-2)", async () => {
    vi.mocked(api.wait).mockImplementation(async () => complete());
    const pages = [];
    for (let page = 0; page < 2; page++) {
      opened(ANSWERED, {
        id: "later",
        follows: "entry",
        question: "Aktualisiere",
        mode: "world_extraction",
        applied: [],
        jobId: "job-2",
      });
      await screen.findByText("3 Namen");
      pages.push(stored()[1]);
    }
    expect(pages[1]).toEqual(pages[0]);
  });

  it("goes on from the newer job after a failure, in the same entry", async () => {
    vi.mocked(api.chat)
      .mockRejectedValueOnce(failure("unavailable", { resume: { jobId: "job-2", part: 5 } }))
      .mockResolvedValueOnce(complete());
    opened(ANSWERED);
    await screen.findByRole("button", { name: GO_ON });
    goOn();
    const again = await screen.findByRole("button", { name: "Weiter ab Teil 5" });
    expect(screen.getByText(PARTIAL)).toBeVisible();
    expect(screen.getAllByText(/„Weiter ab Teil 5“ behält/)).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Erneut versuchen" })).toBeNull();
    fireEvent.click(again);
    await screen.findByText("3 Namen");
    expect(vi.mocked(api.chat).mock.calls[1][4]?.resumeFrom).toBe("job-2");
    expect(stored()).toHaveLength(2);
    expect(stored()[0]).toEqual(plain(ANSWERED));
  });

  it("still goes on from the first job after a cancel", async () => {
    vi.mocked(api.chat).mockImplementationOnce(
      (_question, _history, signal) =>
        new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(new DOMException("x", "AbortError")));
        }),
    );
    opened(ANSWERED);
    await screen.findByRole("button", { name: GO_ON });
    goOn();
    await waitFor(() => expect(api.chat).toHaveBeenCalledTimes(1));
    // The proposals stay usable meanwhile.
    expect(screen.getByText(PARTIAL)).toBeVisible();
    await act(async () => fireEvent.click(screen.getByLabelText("Anfrage abbrechen")));
    expect(await screen.findByRole("button", { name: GO_ON })).toBeVisible();
    expect(stored()[0]).toEqual(plain(ANSWERED));
    expect(stored()[1].resume).toMatchObject(RESUME);
  });

  it.each([
    ["the parts it kept", "the text", "manuscript", { jobId: "job-2", part: 3 }],
    ["nowhere", "the world", "figures", undefined],
  ])(
    "goes on from %s after an answer outdated by a change of %s",
    async (_from, _what, document, resume) => {
      vi.mocked(api.chat).mockResolvedValueOnce({ ...outdated(document), resume: less().resume });
      opened(ANSWERED);
      await screen.findByRole("button", { name: GO_ON });
      goOn();
      await screen.findByText(/^Während die KI las/);
      expect(stored()[1].resume).toEqual(resume);
    },
  );

  it("sends the same key again after a cut, and a new one when it is known for another request (F-N20s3-3)", async () => {
    vi.mocked(api.chat)
      .mockRejectedValueOnce(failure())
      .mockRejectedValueOnce(failure("assistant.idempotency_conflict"))
      .mockResolvedValueOnce(complete());
    opened(ANSWERED);
    await screen.findByRole("button", { name: GO_ON });
    for (const calls of [1, 2, 3]) {
      goOn();
      await waitFor(() => expect(api.chat).toHaveBeenCalledTimes(calls));
      if (calls < 3) await screen.findByRole("button", { name: GO_ON });
    }
    await screen.findByText("3 Namen");
    const calls = vi.mocked(api.chat).mock.calls;
    expect(calls[1][5]).toBe(calls[0][5]);
    // The server does not count the progress id: the job it knows answers with its own.
    expect(calls[1][4]).toEqual({ ...calls[0][4], progressId: expect.any(String) });
    expect(calls[2][5]).not.toBe(calls[1][5]);
  });

  it("announces a partial answer below (F-N20s3-5)", async () => {
    vi.mocked(api.chat).mockResolvedValueOnce(less());
    opened(ANSWERED);
    await screen.findByRole("button", { name: GO_ON });
    goOn();
    await screen.findByText(/^Neuer Durchgang/);
    const regions = [...document.querySelectorAll('.assistant-exchange > [role="status"]')];
    expect(regions.map((region) => region.textContent)).toEqual(["", MISSING]);
  });

  it("advises no new start above a complete answer (F-N20s3-6)", async () => {
    vi.mocked(api.chat).mockResolvedValueOnce(complete());
    opened(ANSWERED);
    await screen.findByRole("button", { name: GO_ON });
    goOn();
    await screen.findByText("3 Namen");
    expect(screen.getByText(MISSING, { selector: ":not(.sr-only)" })).toBeVisible();
    expect(screen.queryByText(/starte „Welt aktualisieren“/)).toBeNull();
    expect(screen.queryByText(/„Weiter ab Teil/)).toBeNull();
  });

  it("offers it no more once a proposal was applied", async () => {
    opened({ ...ANSWERED, applied: [0] });
    expect(await screen.findByText(PARTIAL)).toBeVisible();
    expect(screen.queryByRole("button", { name: GO_ON })).toBeNull();
    expect(screen.getByText(/starte „Welt aktualisieren“/)).toBeVisible();
  });
});

describe("a proposal the world has by now (T-346, D-838)", () => {
  // Tarek Venn, a person, is in the world of the test.
  it("says so and lets the author choose, with the edit kept (F-N20s3-1)", async () => {
    const edited = create("Tarek Venn");
    if (edited.kind === "create_element") edited.element.sub = "Fährmann";
    const { onApply } = opened({
      ...ANSWERED,
      reply: extraction(["Tarek Venn"], true),
      resume: undefined,
      dismissed: [],
      proposalEdits: { 0: edited },
      claimStatuses: { 0: "objective_fact" },
      candidateChoices: {},
      proposalErrors: {},
    });
    const apply = await screen.findByRole("button", { name: "Übernehmen" });
    expect(apply).toBeDisabled();
    expect(screen.getByText(/^Ein Eintrag mit diesem Namen ist schon da/)).toBeVisible();
    fireEvent.click(screen.getByRole("combobox", { name: "Gibt es schon in der Welt" }));
    fireEvent.click(await screen.findByRole("option", { name: "„Tarek Venn“ ergänzen" }));
    await waitFor(() => expect(apply).toBeEnabled());
    fireEvent.click(apply);
    const outcome = onApply.mock.results[0].value;
    expect(outcome.state.nodes).toHaveLength(1);
    expect(outcome.state.nodes[0]).toMatchObject({ id: "tarek", sub: "Fährmann" });
    expect(stored()[0].applied).toEqual([0]);
  });

  it("forgets a choice that is moot when it is applied (F-N20s9-3)", async () => {
    // Nobody in the world is called Adele: what was chosen earlier says nothing any more.
    opened(ANSWERED);
    fireEvent.click(await screen.findByRole("button", { name: "Übernehmen" }));
    await waitFor(() => expect(stored()[0].applied).toEqual([0]));
    expect(stored()[0].candidateChoices).toEqual({});
  });
});

describe("an ignored proposal something hangs on (F-N20s7-2)", () => {
  const read = (name: string, dismissed: number[], resolution?: object) => {
    const hangs: AssistantProposal = {
      kind: "update_element",
      elementId: "new:1",
      patch: { label: "Fährmann" },
    };
    const answer = extraction([name], true);
    return opened({
      ...ANSWERED,
      reply: {
        ...answer,
        proposals: [...answer.proposals, hangs],
        proposalEnvelopes: [
          { proposal: answer.proposals[0], evidence: [], ...(resolution ? { resolution } : {}) },
          { proposal: hangs, evidence: [] },
        ],
      } as AssistantReply,
      resume: undefined,
      dismissed,
      proposalEdits: {},
      claimStatuses: { 0: "objective_fact", 1: "objective_fact" },
      candidateChoices: {},
      proposalErrors: {},
    });
  };

  it("goes to the one element of that name", async () => {
    const { onApply } = read("Tarek Venn", [0]);
    fireEvent.click(await screen.findByRole("button", { name: "Übernehmen" }));
    expect(onApply.mock.results[0].value.state.nodes[0].label).toBe("Fährmann");
    expect(screen.queryByRole("combobox", { name: /Element ist gemeint/ })).toBeNull();
  });

  it("asks which one is meant where several are, and offers no new one", async () => {
    const { onApply } = read("Venn", [0], {
      operation: "element",
      outcome: "ambiguous",
      status: "ambiguous",
      resolvedId: null,
      candidateIds: ["tarek", "x-oda"],
      candidates: [
        { id: "tarek", name: "Tarek Venn", kind: "person" },
        { id: "x-oda", name: "Oda Venn", kind: "person" },
      ],
    });
    const apply = await screen.findByRole("button", { name: "Übernehmen" });
    expect(apply).toBeDisabled();
    fireEvent.click(screen.getByRole("combobox", { name: "Welches Element ist gemeint?" }));
    const option = await screen.findByRole("option", { name: "Tarek Venn" });
    expect(screen.queryByRole("option", { name: "Neu anlegen" })).toBeNull();
    fireEvent.click(option);
    await waitFor(() => expect(apply).toBeEnabled());
    fireEvent.click(apply);
    expect(onApply.mock.results[0].value.state.nodes[0].label).toBe("Fährmann");
  });
});

describe("histories of earlier builds", () => {
  const { reply: before, ...asked } = ANSWERED;

  it("opens one that had set the reply aside while it ran again", async () => {
    vi.mocked(api.wait).mockResolvedValueOnce(complete());
    opened({ ...asked, jobId: "job-2", requestId: "key", before } as AssistantEntry);
    await screen.findByText("3 Namen");
    const [earlier, later] = stored();
    expect(earlier).toEqual(plain(ANSWERED));
    expect(later).toMatchObject({ follows: "entry", applied: [] });
    expect(names(later)).toHaveLength(3);
  });

  it("opens one of v3.26 whose answered entry was asked again", async () => {
    const { resume, candidateChoices, ...entry } = ANSWERED;
    // It had failed while it read these chapters in parts.
    const tried = { chapterIds: ["c2"], runBatches: true, mode: "chat" as const };
    opened({ ...entry, ...tried, error: "Aus", requestId: "key" });
    vi.mocked(api.chat).mockResolvedValueOnce(complete());
    const [exchange] = [...document.querySelectorAll<HTMLElement>(".assistant-exchange")];
    fireEvent.click(within(exchange).getByRole("button", { name: "Erneut versuchen" }));
    await screen.findByText("3 Namen");
    expect(stored()).toHaveLength(2);
    expect(names(stored()[0])).toEqual(["Ada", "Bela"]);
    const [call] = vi.mocked(api.chat).mock.calls;
    expect(call[3]).toEqual(["c2"]);
    expect(call[4]).toMatchObject({ runBatches: true, mode: "chat" });
    // The entry below says how it went; the old message is gone (F-N20s7-5).
    expect(within(exchange).queryByText("Aus")).toBeNull();
    expect(screen.queryByRole("button", { name: "Erneut versuchen" })).toBeNull();
  });
});

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider, translateUiMessage } from "../../i18n";
import { NetworkFailure } from "../../platform";
import { AssistantConversation } from "./AssistantConversation";
import {
  api,
  askQuestion,
  CHAPTERS,
  preferences,
  reply,
  setup,
} from "./AssistantDrawer.testSupport";
import type { AssistantEntry } from "./conversationTypes";
import { SAVE_LIMIT_MS } from "./onceSaved";

describe("assistant conversation content", () => {
  it("shows why a running job cannot go on here and keeps it cancellable (T-421)", async () => {
    const entry = {
      id: "entry",
      question: "Wer ist Ada?",
      applied: [],
      jobId: "job-other-session",
      jobNotice: "assistantJobOtherSession",
    };
    const text =
      "Dieser Auftrag wurde in einer anderen Sitzung gestartet und kann hier nicht weiterlaufen. Brich ihn ab und starte ihn neu.";
    preferences.set("quiltor-assistant:world-1", JSON.stringify([entry]));
    vi.mocked(api.wait).mockImplementation(() => new Promise(() => {}));
    vi.mocked(api.cancelJob).mockResolvedValue({ id: entry.jobId } as never);
    setup();
    expect(await screen.findByText(text)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Anfrage abbrechen" }));
    expect(api.cancelJob).toHaveBeenCalledWith(entry.jobId);
    cleanup();

    // A job that is over says how it ended, not why it could not go on.
    preferences.set(
      "quiltor-assistant:world-1",
      JSON.stringify([{ ...entry, error: "Abgebrochen." }]),
    );
    setup();
    expect(await screen.findByText("Abgebrochen.")).toBeVisible();
    expect(screen.queryByText(text)).toBeNull();
  });
  it("keeps the note on what was not read above a partial extraction's proposals (T-416)", async () => {
    const partial = reply({
      message: "server text",
      mode: "world_extraction",
      proposals: [{ kind: "create_element", tempId: "new:igor", element: { name: "Igor" } }],
      extraction: {
        chapterIds: ["c1", "c2"],
        chapterCount: 2,
        groupCount: 2,
        complete: false,
        missing: [
          { chapterId: "c2", chapterTitle: "Am Fluss", scope: "chapter", reason: "engine" },
        ],
      },
    });
    const entry = { id: "entry", question: "Aktualisiere", applied: [], reply: partial };
    const note = "„Am Fluss“, das ganze Kapitel (die KI war nicht erreichbar)";
    preferences.set("quiltor-assistant:world-1", JSON.stringify([entry]));
    setup();
    const missing = await screen.findByText(note);
    const summary = screen.getByText(/^1 Vorschlag vorbereitet, aber nicht alles wurde gelesen\./);
    // A reply of an earlier visit is not announced: only the notice itself says it.
    expect(screen.getAllByText("Nicht alles wurde gelesen.")).toHaveLength(1);
    expect(
      missing.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    cleanup();

    // Nothing missing: the answer as it was before T-416.
    const { complete: _, missing: __, ...whole } = partial.extraction ?? {};
    preferences.set(
      "quiltor-assistant:world-1",
      JSON.stringify([{ ...entry, reply: { ...partial, extraction: whole } }]),
    );
    setup();
    expect(await screen.findByText("server text")).toBeVisible();
    expect(screen.queryByText("Nicht alles wurde gelesen.")).toBeNull();
  });
  it("has a place to announce a partial extraction before its answer arrives (F-416-15)", () => {
    const waiting: AssistantEntry = { id: "entry", question: "Aktualisiere", applied: [] };
    const none = () => {};
    const at = (entry: AssistantEntry) => (
      <I18nProvider>
        <AssistantConversation
          entries={[entry]}
          sending={false}
          batchProgress={null}
          batchProgressId="progress"
          figures={{ nodes: [], edges: [] }}
          endRef={{ current: null }}
          onDraftChange={none}
          onRetry={none}
          onSendExplicit={none}
          onRunBatch={none}
          onOpenChapterPicker={none}
          onNavigate={none}
          onApply={none}
          onDismiss={none}
          onStartEdit={none}
          onClassifyClaim={none}
        />
      </I18nProvider>
    );
    const { rerender } = render(at(waiting));
    const region = screen.getByRole("status");
    expect(region).toBeEmptyDOMElement();
    const extraction = {
      chapterIds: ["c1"],
      chapterCount: 1,
      groupCount: 1,
      complete: false as const,
    };
    rerender(at({ ...waiting, reply: reply({ extraction: { ...extraction, missing: [] } }) }));
    expect(region).toBeInTheDocument();
    expect(region).toHaveTextContent("Nicht alles wurde gelesen.");
  });
  it.each([true, false])(
    "shows a job's notice only beside its cancel button (sending: %s)",
    (sending) => {
      const entry: AssistantEntry = {
        id: "entry",
        question: "Wer ist Ada?",
        applied: [],
        jobId: "job",
        jobNotice: "assistantJobRestartedTooOften",
      };
      const none = () => {};
      render(
        <I18nProvider>
          <AssistantConversation
            entries={[entry]}
            sending={sending}
            batchProgress={null}
            batchProgressId="progress"
            figures={{ nodes: [], edges: [] }}
            endRef={{ current: null }}
            onDraftChange={none}
            onRetry={none}
            onSendExplicit={none}
            onRunBatch={none}
            onOpenChapterPicker={none}
            onNavigate={none}
            onApply={none}
            onDismiss={none}
            onStartEdit={none}
            onClassifyClaim={none}
          />
        </I18nProvider>,
      );
      const notice = screen.queryByText(
        "Diese Anfrage wurde zu oft neu gestartet. Quiltor rechnet hier nicht weiter. Brich sie ab und stelle sie neu.",
      );
      expect(notice !== null).toBe(sending);
    },
  );
  it("does not start an assistant job after a failed flush and permits retry", async () => {
    const flush = vi
      .fn()
      .mockRejectedValueOnce(new Error("Draft could not be saved"))
      .mockResolvedValue(undefined);
    vi.mocked(api.chat).mockResolvedValue(reply());
    setup("world-1", CHAPTERS, true, flush);
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Prüfe die neue Planung.");
    expect(await screen.findByText("Draft could not be saved")).toBeVisible();
    expect(api.chat).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Erneut versuchen" }));
    await waitFor(() => expect(api.chat).toHaveBeenCalledOnce());
  });
  it("shows a missing-dependency reason and leaves a skipped proposal available for retry", async () => {
    vi.mocked(api.chat).mockResolvedValue(
      reply({
        proposals: [
          { kind: "create_relationship", relationship: { from: "tarek", to: "new:missing" } },
        ],
      }),
    );
    const { onApply } = setup();
    onApply.mockReturnValue({
      appliedIndices: [],
      skipped: [{ index: 0, reason: "missing_element" }],
    });
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Verbinde die Figuren.");
    fireEvent.click(await screen.findByRole("button", { name: "Übernehmen" }));
    expect(
      await screen.findByText(
        "Übernimm zuerst die benötigten Elemente. Danach kannst du diesen Vorschlag erneut übernehmen.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Übernehmen" })).toBeEnabled();
    expect(screen.queryByText("Übernommen")).not.toBeInTheDocument();
  });
  it("applies one proposal and records its applied state", async () => {
    const proposals = [
      { kind: "create_element" as const, tempId: "new:igor", element: { name: "Igor" } },
    ];
    vi.mocked(api.chat).mockResolvedValue(reply({ proposals }));
    const { onApply } = setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Lege Igor an.");
    fireEvent.click(await screen.findByText("Übernehmen"));
    expect(onApply).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          kind: "create_element",
          element: { name: "Igor" },
          tempId: expect.stringMatching(/^new:.+:igor$/),
        }),
      ],
      expect.any(Array),
    );
    expect(await screen.findByText("Übernommen")).toBeInTheDocument();
  });

  it("only permits applying grouped proposals atomically", async () => {
    const proposals = [
      { kind: "create_element" as const, tempId: "new:igor", element: { name: "Igor" } },
      {
        kind: "create_relationship" as const,
        relationship: { from: "tarek", to: "new:igor", label: "Vater von" },
      },
    ];
    vi.mocked(api.chat).mockResolvedValue(
      reply({
        proposals,
        proposalGroup: { id: "task", title: "Igor anlegen", proposalIndexes: [0, 1] },
      }),
    );
    setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Lege Igor als Sohn von Tarek an.");
    const individualButtons = await screen.findAllByText("Im Paket");
    expect(individualButtons).toHaveLength(2);
    expect(individualButtons[0].closest("button")).toBeDisabled();
    expect(screen.getByText("Alle übernehmen").closest("button")).not.toBeDisabled();
  });

  it("navigates from a source to its owned workspace target", async () => {
    vi.mocked(api.chat).mockResolvedValue(
      reply({
        sources: [
          {
            id: "element:tarek",
            kind: "element",
            contextClass: "canon",
            title: "Tarek Venn",
            text: "...",
            target: { workspace: "figures", id: "tarek" },
          },
        ],
      }),
    );
    const { onNavigate } = setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Wer ist Tarek?");
    fireEvent.click(await screen.findByText("Tarek Venn"));
    expect(onNavigate).toHaveBeenCalledWith({ workspace: "figures", id: "tarek" });
  });

  it("keeps a set-aside manuscript source identifiable without changing its target", async () => {
    vi.mocked(api.chat).mockResolvedValue(
      reply({
        sources: [
          {
            id: "chapter:draft:0",
            kind: "chapter",
            contextClass: "manuscript",
            documentStatus: "set_aside",
            title: "Entwurf",
            text: "Zinnoberdrache",
            target: { workspace: "text", id: "draft" },
          },
        ],
      }),
    );
    const { onNavigate } = setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Prüfe den Entwurf.");
    expect(await screen.findByText("Zurückgestellt")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Entwurf"));
    expect(onNavigate).toHaveBeenCalledWith({
      workspace: "text",
      id: "draft",
      passage: "Zinnoberdrache",
    });
  });

  it("marks Storyboard sources as planning context and navigates to the exact card", async () => {
    vi.mocked(api.chat).mockResolvedValue(
      reply({
        sources: [
          {
            id: "storyboard:turning-point",
            kind: "storyboard",
            contextClass: "planning",
            title: "Wendepunkt",
            text: "Mögliche Wendung",
            target: {
              workspace: "storyboard",
              id: "turning-point",
              boardId: "plot-board",
            },
          },
        ],
      }),
    );
    const { onNavigate } = setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Welche Wendung ist geplant?");

    fireEvent.click(await screen.findByText("Quellen · 1"));
    expect(await screen.findByText("Planung")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Planungsquelle öffnen: Wendepunkt" }));
    expect(onNavigate).toHaveBeenCalledWith({
      workspace: "storyboard",
      id: "turning-point",
      boardId: "plot-board",
    });
  });

  it("labels the whole answer as non-canon when planning context contributed", async () => {
    vi.mocked(api.chat).mockResolvedValue(reply({ contextClassesUsed: ["canon", "planning"] }));
    setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Welche Ideen sind noch offen?");

    expect(
      await screen.findByRole("note", { name: "Storyboard-Planung · nicht Kanon" }),
    ).toBeVisible();
  });

  it("sends a selected clarification candidate as an explicit follow-up", async () => {
    vi.mocked(api.chat)
      .mockResolvedValueOnce(
        reply({
          message: "Welches Element meinst du?",
          clarification: { candidates: [{ id: "tarek", name: "Tarek Venn", kind: "person" }] },
        }),
      )
      .mockResolvedValueOnce(reply({ message: "Eindeutig." }));
    setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Ergänze sein Profil.");
    fireEvent.click(await screen.findByRole("button", { name: "Tarek Venn" }));
    await screen.findByText("Eindeutig.");
    expect(vi.mocked(api.chat).mock.calls[1][0]).toContain("[tarek]");
  });

  it("adds source ids as machine-readable history references", async () => {
    vi.mocked(api.chat)
      .mockResolvedValueOnce(
        reply({
          sources: [
            {
              id: "element:tarek",
              kind: "element",
              contextClass: "canon",
              title: "Tarek",
              text: "",
              target: { workspace: "figures", id: "tarek" },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(reply());
    setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Wer ist Tarek?");
    await screen.findByText("Tarek");
    await askQuestion("Und sein Profil?");
    await waitFor(() => expect(api.chat).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.chat).mock.calls[1][1]).toContainEqual(
      expect.objectContaining({ role: "assistant", references: ["element:tarek"] }),
    );
  });

  it("flushes document autosaves before the assistant job snapshots them", async () => {
    let finishFlush: (() => void) | undefined;
    const onBeforeSend = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishFlush = resolve;
        }),
    );
    vi.mocked(api.chat).mockResolvedValue(reply());
    setup("world-1", CHAPTERS, true, onBeforeSend);
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Was ist auf dem Storyboard geplant?");

    await waitFor(() => expect(onBeforeSend).toHaveBeenCalledTimes(1));
    expect(api.chat).not.toHaveBeenCalled();
    finishFlush?.();
    await waitFor(() => expect(api.chat).toHaveBeenCalledTimes(1));
  });

  it("gives a save up that never returns, and asks again on a click (T-585, N11)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const onBeforeSend = vi
        .fn<() => Promise<void>>()
        .mockReturnValueOnce(new Promise(() => {}))
        .mockResolvedValue(undefined);
      vi.mocked(api.chat).mockResolvedValue(reply({ message: "Jetzt hat es geklappt." }));
      setup("world-1", CHAPTERS, true, onBeforeSend);
      await screen.findByText("Was soll ich in der Welt nachtragen?");
      await askQuestion("Wer ist Tarek?");
      const stuck = translateUiMessage("de", "assistantErrorSaveStuck");
      await act(() => vi.advanceTimersByTimeAsync(SAVE_LIMIT_MS / 2));
      expect(screen.queryByText(stuck)).not.toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(SAVE_LIMIT_MS / 2));
      expect(await screen.findByText(stuck)).toBeInTheDocument();
      expect(api.chat).not.toHaveBeenCalled();
      fireEvent.click(screen.getByText("Erneut versuchen"));
      expect(await screen.findByText("Jetzt hat es geklappt.")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends the wait for a save on a cancel", async () => {
    const onBeforeSend = vi.fn(() => new Promise<void>(() => {}));
    setup("world-1", CHAPTERS, true, onBeforeSend);
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Wer ist Tarek?");
    fireEvent.click(await screen.findByRole("button", { name: "Anfrage abbrechen" }));
    expect(await screen.findByText("Anfrage abgebrochen.")).toBeInTheDocument();
    expect(api.chat).not.toHaveBeenCalled();
  });

  it.each([
    ["Chromium", "Failed to fetch"],
    ["Firefox", "NetworkError when attempting to fetch resource."],
    ["Safari", "Load failed"],
  ])("words a connection lost while saving before the send, whatever %s says", async (_b, text) => {
    const onBeforeSend = vi.fn().mockRejectedValue(new NetworkFailure(text, new TypeError(text)));
    setup("world-1", CHAPTERS, true, onBeforeSend);
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Wer ist Tarek?");

    expect(
      await screen.findByText(
        "Der Server ist nicht erreichbar. Prüfe deine Verbindung und versuche es noch einmal.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(text)).not.toBeInTheDocument();
    expect(api.chat).not.toHaveBeenCalled();
  });

  it("keeps the text of a TypeError that is not a lost connection", async () => {
    const onBeforeSend = vi.fn().mockRejectedValue(new TypeError("x is not a function"));
    setup("world-1", CHAPTERS, true, onBeforeSend);
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Wer ist Tarek?");

    expect(await screen.findByText("x is not a function")).toBeInTheDocument();
  });

  it("persists transcripts per world", async () => {
    vi.mocked(api.chat).mockResolvedValue(reply({ message: "Gemerkt." }));
    const { unmount } = setup("world-a");
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Wer ist Tarek?");
    await screen.findByText("Gemerkt.");
    unmount();

    setup("world-a");
    expect(await screen.findByText("Wer ist Tarek?")).toBeInTheDocument();
    cleanup();

    setup("world-b");
    expect(await screen.findByText("Was soll ich in der Welt nachtragen?")).toBeInTheDocument();
  });

  it("clears the persisted transcript after new-chat confirmation", async () => {
    vi.mocked(api.chat).mockResolvedValue(reply({ message: "Gemerkt." }));
    setup("world-clear");
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Wer ist Tarek?");
    await screen.findByText("Gemerkt.");
    fireEvent.click(screen.getByLabelText("Neuer Chat"));
    fireEvent.click(screen.getByText("Neuer Chat starten"));
    expect(await screen.findByText("Was soll ich in der Welt nachtragen?")).toBeInTheDocument();
    expect(JSON.parse(preferences.get("quiltor-assistant:world-clear") || "[]")).toEqual([]);
  });

  it("sends selected chapter ids and exposes their count in the summary", async () => {
    vi.mocked(api.chat).mockResolvedValue(reply());
    setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    const trigger = screen.getByRole("button", { name: "Kontext: gesamte Welt" });
    fireEvent.click(trigger);
    const picker = screen.getByRole("dialog", { name: "Kapitel einzeln auswählen" });
    const chapter = within(picker).getByRole("checkbox", { name: "1. Die Krönung" });
    await waitFor(() => expect(chapter).toHaveFocus());
    fireEvent.click(chapter);
    expect(screen.getByText("Kontext: Kapitelauswahl (1)")).toBeInTheDocument();
    fireEvent.keyDown(picker, { key: "Escape" });
    await waitFor(() => expect(picker).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
    await askQuestion("Fasse das zusammen.");
    await waitFor(() => expect(api.chat).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.chat).mock.calls[0][3]).toEqual(["c1"]);
  });

  it("omits the chapter picker when there are no manuscript chapters", async () => {
    setup("world-empty", []);
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    expect(screen.queryByText("Kontext: gesamte Welt")).not.toBeInTheDocument();
  });

  it("requires epistemic review before an extracted statement becomes canon", async () => {
    const proposal = {
      kind: "create_element" as const,
      tempId: "new:nova",
      element: { name: "Nova" },
    };
    vi.mocked(api.chat).mockResolvedValue(
      reply({
        mode: "world_extraction",
        proposals: [proposal],
        proposalGroups: [{ id: "elements", proposalIndexes: [0] }],
        proposalEnvelopes: [
          {
            proposal,
            claimStatus: "unresolved",
            evidence: [
              {
                id: "chapter:c1:0",
                kind: "chapter",
                contextClass: "manuscript",
                title: "Die Krönung",
                text: "Nova kommt.",
                target: { workspace: "text", id: "c1" },
              },
            ],
          },
        ],
      }),
    );
    const { onApply } = setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    fireEvent.click(screen.getByRole("button", { name: "Welt aktualisieren" }));

    const apply = await screen.findByRole("button", { name: "Übernehmen" });
    expect(apply).toBeDisabled();
    expect(screen.getByText("Belege · 1")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("combobox", { name: "Aussage einordnen" }));
    fireEvent.click(await screen.findByRole("option", { name: "Objektiver Weltfakt" }));
    expect(apply).not.toBeDisabled();
    fireEvent.click(apply);

    expect(onApply).toHaveBeenCalledWith(
      [expect.objectContaining({ kind: "create_element", element: { name: "Nova" } })],
      expect.any(Array),
    );
  });

  it("lets the author choose which element an ambiguous name means before anything is created", async () => {
    // T-344: "Herr Brandt" fits Oda and Karl Brandt. Nothing is created until the author
    // chooses; then what hangs on the proposal points at the chosen element.
    const ambiguous = {
      kind: "create_element" as const,
      tempId: "new:brandt",
      element: { type: "person" as const, name: "Herr Brandt" },
    };
    const dependent = {
      kind: "create_relationship" as const,
      relationship: { from: "new:brandt", to: "tarek" },
    };
    vi.mocked(api.chat).mockResolvedValue(
      reply({
        mode: "world_extraction",
        proposals: [ambiguous, dependent],
        proposalGroups: [
          { id: "elements", proposalIndexes: [0] },
          { id: "relationships", proposalIndexes: [1] },
        ],
        proposalEnvelopes: [
          {
            proposal: ambiguous,
            claimStatus: "objective_fact",
            evidence: [],
            resolution: {
              operation: "element",
              outcome: "ambiguous",
              status: "ambiguous",
              resolvedId: null,
              candidateIds: ["oda", "karl"],
              candidates: [
                { id: "oda", name: "Oda Brandt", kind: "person" },
                { id: "karl", name: "Karl Brandt", kind: "person" },
              ],
            },
          },
          { proposal: dependent, claimStatus: "objective_fact", evidence: [] },
        ],
      }),
    );
    const { onApply } = setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    fireEvent.click(screen.getByRole("button", { name: "Welt aktualisieren" }));

    const [applyElement, applyRelationship] = await screen.findAllByRole("button", {
      name: "Übernehmen",
    });
    expect(applyElement).toBeDisabled();
    expect(applyRelationship).toBeDisabled();
    expect(
      screen.getAllByText(
        "Der Name passt zu mehreren Elementen. Wähle, welches gemeint ist; bis dahin wird nichts angelegt.",
      ).length,
    ).toBeGreaterThan(0);
    expect(
      screen.getAllByText(
        "Hängt an einem Vorschlag, bei dem noch zu wählen ist, welches Element gemeint ist.",
      ).length,
    ).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("combobox", { name: "Welches Element ist gemeint?" }));
    fireEvent.click(await screen.findByRole("option", { name: "Oda Brandt" }));
    await waitFor(() => expect(applyRelationship).not.toBeDisabled());

    fireEvent.click(applyRelationship);
    expect(onApply).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          kind: "create_relationship",
          relationship: expect.objectContaining({ from: "oda", to: "tarek" }),
        }),
      ],
      expect.any(Array),
    );
    onApply.mockClear();
    fireEvent.click(applyElement);
    // The chosen element exists: applying the proposal creates nothing.
    expect(onApply).not.toHaveBeenCalled();
    expect(await screen.findAllByText("Übernommen")).not.toHaveLength(0);
  });

  it("edits a proposal before applying it", async () => {
    vi.mocked(api.chat).mockResolvedValue(
      reply({
        proposals: [{ kind: "create_element", tempId: "new:igor", element: { name: "Igor" } }],
      }),
    );
    const { onApply } = setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Lege Igor an.");

    fireEvent.click(await screen.findByText("Bearbeiten"));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Igor Venn" } });
    fireEvent.click(screen.getByText("Änderung speichern"));
    fireEvent.click(screen.getByText("Übernehmen"));

    expect(onApply).toHaveBeenCalledWith(
      [expect.objectContaining({ element: expect.objectContaining({ name: "Igor Venn" }) })],
      expect.any(Array),
    );
  });

  it("discards an open proposal editor when the drawer closes", async () => {
    vi.mocked(api.chat).mockResolvedValue(
      reply({
        proposals: [{ kind: "create_element", tempId: "new:igor", element: { name: "Igor" } }],
      }),
    );
    const { setOpen } = setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Lege Igor an.");

    fireEvent.click(await screen.findByText("Bearbeiten"));
    expect(screen.getByRole("dialog", { name: "Bearbeiten" })).toBeInTheDocument();

    setOpen(false);
    setOpen(true);
    await screen.findByText("Lege Igor an.");
    expect(screen.queryByRole("dialog", { name: "Bearbeiten" })).not.toBeInTheDocument();
  });

  it("closes the chapter picker when the drawer closes", async () => {
    const { setOpen } = setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    const trigger = () => screen.getByRole("button", { name: /Kontext: gesamte Welt/ });
    fireEvent.click(trigger());
    expect(trigger()).toHaveAttribute("aria-expanded", "true");

    setOpen(false);
    setOpen(true);
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps the proposal editor and its draft across a compact/regular layout switch", async () => {
    // A controllable "(max-width: 719px)" query: rotating a tablet flips it.
    let compact = false;
    const listeners = new Set<() => void>();
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({
        get matches() {
          return compact;
        },
        addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
        removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
      })),
    );
    const resize = (next: boolean) =>
      act(() => {
        compact = next;
        for (const listener of [...listeners]) listener();
      });
    try {
      vi.mocked(api.chat).mockResolvedValue(
        reply({
          proposals: [{ kind: "create_element", tempId: "new:igor", element: { name: "Igor" } }],
        }),
      );
      const { onApply } = setup();
      await screen.findByText("Was soll ich in der Welt nachtragen?");
      await askQuestion("Lege Igor an.");
      fireEvent.click(await screen.findByText("Bearbeiten"));
      fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Igor Venn" } });

      // Below 720 px the drawer becomes a modal sheet and the editor its own body-level modal.
      resize(true);
      // The sheet behind the editor is obscured (aria-hidden, inert), so it has no
      // accessible name to query by.
      const sheet = document.querySelector('[role="dialog"][aria-label="Lokaler Assistent"]');
      expect(sheet).not.toBeNull();
      const compactEditor = screen.getByRole("dialog", { name: "Bearbeiten" });
      expect(sheet).not.toContainElement(compactEditor);
      expect(compactEditor.closest("[inert]")).toBeNull();
      expect(within(compactEditor).getByLabelText("Name")).toHaveValue("Igor Venn");

      // Back above 720 px the editor sits beside the side panel again, draft intact.
      resize(false);
      const panel = screen.getByRole("complementary", { name: "Lokaler Assistent" });
      const regularEditor = within(panel).getByRole("dialog", { name: "Bearbeiten" });
      expect(within(regularEditor).getByLabelText("Name")).toHaveValue("Igor Venn");

      fireEvent.click(within(regularEditor).getByText("Änderung speichern"));
      fireEvent.click(screen.getByText("Übernehmen"));
      expect(onApply).toHaveBeenCalledWith(
        [expect.objectContaining({ element: expect.objectContaining({ name: "Igor Venn" }) })],
        expect.any(Array),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps ignored proposals out of the apply operation", async () => {
    vi.mocked(api.chat).mockResolvedValue(
      reply({
        proposals: [{ kind: "create_element", tempId: "new:igor", element: { name: "Igor" } }],
      }),
    );
    const { onApply } = setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Lege Igor an.");
    fireEvent.click(await screen.findByText("Ignorieren"));

    expect(screen.getByText("Ignoriert")).toBeInTheDocument();
    expect(screen.getByText("Alle übernehmen").closest("button")).toBeDisabled();
    expect(onApply).not.toHaveBeenCalled();
  });

  it("applies a reviewed extraction group as one history operation", async () => {
    const proposals = [
      { kind: "create_element" as const, tempId: "new:nova", element: { name: "Nova" } },
      {
        kind: "create_element" as const,
        tempId: "new:hafen",
        element: { name: "Alter Hafen", type: "ort" as const },
      },
    ];
    vi.mocked(api.chat).mockResolvedValue(
      reply({
        mode: "world_extraction",
        proposals,
        proposalGroups: [{ id: "elements", proposalIndexes: [0, 1] }],
        proposalEnvelopes: proposals.map((proposal) => ({
          proposal,
          evidence: [],
          claimStatus: "objective_fact" as const,
        })),
      }),
    );
    const { onApply } = setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    fireEvent.click(screen.getByRole("button", { name: "Welt aktualisieren" }));
    fireEvent.click(await screen.findByText("Gruppe übernehmen"));

    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply.mock.calls[0][0]).toHaveLength(2);
    expect(onApply).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ kind: "create_element", element: { name: "Nova" } }),
        expect.objectContaining({
          kind: "create_element",
          element: { name: "Alter Hafen", type: "ort" },
        }),
      ]),
      expect.any(Array),
    );
  });
});

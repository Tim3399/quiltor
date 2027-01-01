import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { translateUiMessage } from "../../i18n";
import type { AssistantJobWait } from "../../platform";
import { api, askQuestion, job, preferences, reply, setup } from "./AssistantDrawer.testSupport";
import type { AssistantReply } from "./model";

describe("assistant job lifecycle", () => {
  it("shows sending state until the reply arrives", async () => {
    let resolveChat!: (value: AssistantReply) => void;
    vi.mocked(api.chat).mockReturnValue(
      new Promise((resolve) => {
        resolveChat = resolve;
      }),
    );
    setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Wer ist Tarek?");
    expect(
      screen.getByPlaceholderText("Figur anlegen, Beziehung ändern, Timeline prüfen …"),
    ).toBeDisabled();
    expect(screen.getByText(/durchsuche deine Welt/)).toBeInTheDocument();
    await act(async () => resolveChat(reply({ message: "Tarek ist ein Ritter." })));
    expect(await screen.findByText("Tarek ist ein Ritter.")).toBeInTheDocument();
    expect(screen.queryByText(/durchsuche deine Welt/)).not.toBeInTheDocument();
  });

  it("persists the logical request id before the server acknowledges a job", async () => {
    let resolveChat!: (value: AssistantReply) => void;
    vi.mocked(api.chat).mockReturnValue(
      new Promise((resolve) => {
        resolveChat = resolve;
      }),
    );
    setup("world-durable-request");
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Wer ist Tarek?");

    const saved = JSON.parse(preferences.get("quiltor-assistant:world-durable-request") || "[]");
    expect(saved[0].question).toBe("Wer ist Tarek?");
    expect(saved[0].requestId).toEqual(expect.any(String));
    await act(async () => resolveChat(reply()));
  });

  it("synchronously blocks duplicate submits before React state commits", async () => {
    let resolveChat!: (value: AssistantReply) => void;
    vi.mocked(api.chat).mockReturnValue(
      new Promise((resolve) => {
        resolveChat = resolve;
      }),
    );
    const { onBeforeSend } = setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    const input = screen.getByPlaceholderText("Figur anlegen, Beziehung ändern, Timeline prüfen …");
    fireEvent.change(input, { target: { value: "Wer ist Tarek?" } });

    fireEvent.keyDown(input, { key: "Enter", shiftKey: false });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: false });

    expect(onBeforeSend).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(api.chat).toHaveBeenCalledTimes(1));
    await act(async () => resolveChat(reply()));
  });

  it("keeps an in-flight reply while the mounted drawer is closed", async () => {
    let resolveChat!: (value: AssistantReply) => void;
    vi.mocked(api.chat).mockReturnValue(
      new Promise((resolve) => {
        resolveChat = resolve;
      }),
    );
    const { setOpen } = setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Wer ist Tarek?");
    expect(screen.getByText(/durchsuche deine Welt/)).toBeInTheDocument();

    setOpen(false);
    expect(screen.queryByText(/durchsuche deine Welt/)).not.toBeInTheDocument();
    await act(async () => resolveChat(reply({ message: "Tarek ist ein Ritter." })));

    setOpen(true);
    expect(await screen.findByText("Tarek ist ein Ritter.")).toBeInTheDocument();
    expect(api.chat).toHaveBeenCalledTimes(1);
  });

  it("resumes a persisted server job after reload without resending", async () => {
    preferences.set(
      "quiltor-assistant:world-resume",
      JSON.stringify([
        {
          id: "entry-1",
          question: "Wer ist Tarek?",
          applied: [],
          requestId: "request-1",
          jobId: "job-1",
        },
      ]),
    );
    vi.mocked(api.wait).mockResolvedValue(reply({ message: "Tarek ist ein Ritter." }));

    setup("world-resume");

    expect(await screen.findByText("Tarek ist ein Ritter.")).toBeInTheDocument();
    expect(api.wait).toHaveBeenCalledWith("job-1", expect.any(AbortSignal), expect.any(Function));
    expect(api.chat).not.toHaveBeenCalled();
  });

  it("shows the running part of a resumed world update (T-530)", async () => {
    preferences.set(
      "quiltor-assistant:world-resume-batch",
      JSON.stringify([
        {
          id: "entry-1",
          question: "Trage nach.",
          applied: [],
          requestId: "request-1",
          jobId: "job-1",
          progressId: "progress-1",
          runBatches: true,
        },
      ]),
    );
    vi.mocked(api.progress).mockResolvedValue({
      ok: true,
      progress: {
        total: 3,
        done: 1,
        labelKey: "chapterGroupPartLabel",
        labelParams: { titles: "Der Hafen", part: 2, parts: 3 },
        startedAt: 1,
        updatedAt: 2,
      },
    });
    vi.mocked(api.wait).mockReturnValue(new Promise(() => {}));

    setup("world-resume-batch");

    const progress = await screen.findByRole("progressbar", {
      name: "Liest: Der Hafen. Teil 2 von etwa 3",
    });
    expect(api.progress).toHaveBeenCalledWith("progress-1");
    expect(progress).toHaveAttribute("aria-valuenow", "1");
    expect(progress).toHaveAttribute("aria-valuetext", "1 von etwa 3 Teilen fertig");
    expect(api.chat).not.toHaveBeenCalled();
  });

  it("says what an open job waits for, and no longer once it goes on (T-585)", async () => {
    let tell: (wait: AssistantJobWait) => void = () => {};
    let answer: (value: AssistantReply) => void = () => {};
    vi.mocked(api.chat).mockImplementation((...args) => {
      tell = args[8] ?? tell;
      return new Promise((resolve) => {
        answer = resolve;
      });
    });
    setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Wer ist Tarek?");
    await waitFor(() => expect(api.chat).toHaveBeenCalledTimes(1));
    const queued = translateUiMessage("de", "assistantJobQueued");
    const unreachable = translateUiMessage("de", "assistantJobUnreachable");
    act(() => tell("queued"));
    expect(screen.getByText(queued)).toBeInTheDocument();
    act(() => tell("unreachable"));
    expect(screen.getByText(unreachable)).toBeInTheDocument();
    expect(screen.queryByText(queued)).not.toBeInTheDocument();
    act(() => tell(null));
    expect(screen.queryByText(unreachable)).not.toBeInTheDocument();
    act(() => tell("unreachable"));
    await act(async () => answer(reply({ message: "Tarek ist ein Ritter." })));
    expect(await screen.findByText("Tarek ist ein Ritter.")).toBeInTheDocument();
    expect(screen.queryByText(unreachable)).not.toBeInTheDocument();
  });

  it("retries the same question after an error", async () => {
    vi.mocked(api.chat)
      .mockRejectedValueOnce(new Error("Das lokale Modell ist nicht erreichbar."))
      .mockResolvedValueOnce(reply({ message: "Jetzt hat es geklappt." }));
    setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Wer ist Tarek?");
    expect(await screen.findByText("Das lokale Modell ist nicht erreichbar.")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Erneut versuchen"));
    expect(await screen.findByText("Jetzt hat es geklappt.")).toBeInTheDocument();
    expect(api.chat).toHaveBeenCalledTimes(2);
    expect(vi.mocked(api.chat).mock.calls[1][0]).toBe("Wer ist Tarek?");
    expect(screen.getAllByText("Wer ist Tarek?")).toHaveLength(1);
  });

  it("reuses the idempotency key after an ambiguous creation failure", async () => {
    vi.mocked(api.chat)
      .mockRejectedValueOnce(new TypeError("network disconnected"))
      .mockResolvedValueOnce(reply({ message: "Wieder verbunden." }));
    setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Wer ist Tarek?");
    await screen.findByText("network disconnected");

    const firstKey = vi.mocked(api.chat).mock.calls[0][5];
    fireEvent.click(screen.getByText("Erneut versuchen"));
    await screen.findByText("Wieder verbunden.");

    expect(vi.mocked(api.chat).mock.calls[1][5]).toBe(firstKey);
  });

  it("aborts local polling and cancels an acknowledged server job", async () => {
    vi.mocked(api.chat).mockImplementation(
      (_question, _history, signal, _chapterIds, _batch, _key, onJobCreated) => {
        onJobCreated?.(job({ id: "job-cancel" }));
        return new Promise((_, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("aborted", "AbortError")),
            { once: true },
          );
        });
      },
    );
    setup();
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Wer ist Tarek?");
    // Acknowledged: the mock names the job as soon as it is asked.
    await waitFor(() => expect(api.chat).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByLabelText("Anfrage abbrechen"));

    expect(await screen.findByText("Anfrage abgebrochen.")).toBeInTheDocument();
    expect(api.cancelJob).toHaveBeenCalledWith("job-cancel");
  });

  it("offers to read the one chapter of a book in parts, not all chapters", async () => {
    vi.mocked(api.chat).mockResolvedValueOnce(
      reply({ broadScope: { chapterCount: 1, estimateSeconds: 10 } }),
    );
    setup("world-one-chapter");
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Prüfe alle Kapitel.");
    expect(
      await screen.findByRole("button", { name: "Das Kapitel in Teilen lesen" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Alle Kapitel in Teilen lesen" })).toBeNull();
  });

  it("announces batch progress while a chapter-group job is running", async () => {
    let resolveBatch!: (value: AssistantReply) => void;
    vi.mocked(api.progress).mockResolvedValue({
      ok: true,
      progress: { total: 2, done: 1, startedAt: 1, updatedAt: 2 },
    });
    vi.mocked(api.chat)
      .mockResolvedValueOnce(
        reply({
          broadScope: { chapterCount: 2, estimateSeconds: 10 },
        }),
      )
      .mockImplementationOnce(
        (_question, _history, _signal, _chapterIds, _batch, _key, onJobCreated) => {
          onJobCreated?.(job({ id: "job-batch", progressId: "progress-1" }));
          return new Promise((resolve) => {
            resolveBatch = resolve;
          });
        },
      );

    setup("world-batch");
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Prüfe alle Kapitel.");
    const readInParts = await screen.findByRole("button", { name: "Alle Kapitel in Teilen lesen" });
    // T-534: both actions wrap instead of cutting their labels in a narrow panel.
    for (const name of ["Kapitel einzeln auswählen", "Alle Kapitel in Teilen lesen"]) {
      expect(screen.getByRole("button", { name })).toHaveAttribute("data-label-overflow", "wrap");
    }
    fireEvent.click(readInParts);

    const progress = await screen.findByRole("progressbar", {
      name: "Kapitel werden gelesen …",
    });
    expect(progress).toHaveAttribute("aria-valuenow", "1");
    expect(progress).toHaveAttribute("aria-valuemax", "2");
    await act(async () => resolveBatch(reply()));
    // The answer stands below; the earlier one stays, and only a world update is a new run.
    expect(document.querySelectorAll(".assistant-answer")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Alle Kapitel in Teilen lesen" })).toBeVisible();
    expect(screen.queryByText(/^Neuer Durchgang/)).toBeNull();
  });

  it("keeps the bar moving without a value while no part is finished (T-530)", async () => {
    let resolveBatch!: (value: AssistantReply) => void;
    vi.mocked(api.progress).mockResolvedValue({
      ok: true,
      progress: { total: 2, done: 0, startedAt: 1, updatedAt: 2 },
    });
    vi.mocked(api.chat)
      .mockResolvedValueOnce(
        reply({
          broadScope: { chapterCount: 2, estimateSeconds: 10 },
        }),
      )
      .mockImplementationOnce(
        (_question, _history, _signal, _chapterIds, _batch, _key, onJobCreated) => {
          onJobCreated?.(job({ id: "job-batch", progressId: "progress-1" }));
          return new Promise((resolve) => {
            resolveBatch = resolve;
          });
        },
      );

    setup("world-batch");
    await screen.findByText("Was soll ich in der Welt nachtragen?");
    await askQuestion("Prüfe alle Kapitel.");
    fireEvent.click(await screen.findByRole("button", { name: "Alle Kapitel in Teilen lesen" }));

    await waitFor(() => expect(api.progress).toHaveBeenCalled());
    const progress = await screen.findByRole("progressbar", {
      name: "Kapitel werden gelesen …",
    });
    expect(progress).not.toHaveAttribute("aria-valuenow");
    expect(progress).not.toHaveAttribute("aria-valuetext");
    await act(async () => resolveBatch(reply()));
  });
});

import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { de } from "../../../../../locales/de";
import en from "../../../../../locales/en";
import { ApplicationGatewayError, quiltorClient, type RelayNext } from "../../platform";
import { CapabilitiesProvider, type InstanceCapabilities } from "../../shared/capabilities";
import type { AssistantEntry } from "./conversationTypes";
import type { ClientEngineResult } from "./engines/types";
import { stubJobLocks } from "./jobLocks.testSupport";
import type { AssistantJobState, AssistantReply } from "./model";
import { useAssistantConversation } from "./useAssistantConversation";

// T-421: after a reload or a change of worlds the page works its open client job on.

const engines = vi.hoisted(() => ({
  webllm: vi.fn<(payload: unknown, signal: AbortSignal) => Promise<ClientEngineResult>>(),
  cloud: vi.fn<(payload: unknown, signal: AbortSignal) => Promise<ClientEngineResult>>(),
  available: ["webllm", "cloud"] as ("webllm" | "cloud")[],
  resumeWebllm: null as null | (() => Promise<ClientEngineResult>),
}));

vi.mock("./engines/registry", () => ({
  clientEngineSlots: () =>
    Object.fromEntries(
      engines.available.map((kind) => [
        kind,
        {
          executor: { execute: engines[kind] },
          ...(kind === "webllm" && engines.resumeWebllm
            ? { resumeExecutor: { execute: engines.resumeWebllm } }
            : {}),
          wire: () => ({ kind }),
        },
      ]),
    ),
}));

const KNOWN: InstanceCapabilities = {
  multiUser: true,
  signOut: true,
  deviceSync: true,
  clientAi: true,
};
const assistant = quiltorClient.application.assistant;
const reply = { ok: true, message: "Fertig.", proposals: [], sources: [] } as AssistantReply;

// A new id per test: the page remembers the jobs it was refused, as it does in the product.
let count = 0;
let jobId = "";
let stored: Map<string, string>;
let order: string[];
let locks: ReturnType<typeof stubJobLocks>;
let answerJob: (answer: AssistantReply) => void;
let polls: RelayNext[];

const history = (): AssistantEntry[] =>
  JSON.parse(stored.get("quiltor-assistant:welt") ?? "[]") as AssistantEntry[];

beforeEach(() => {
  count += 1;
  jobId = `job-${count}`;
  engines.available = ["webllm", "cloud"];
  engines.resumeWebllm = null;
  engines.webllm.mockReset().mockResolvedValue({ content: "webllm", finishReason: "stop" });
  engines.cloud.mockReset().mockResolvedValue({ content: "cloud", finishReason: "stop" });
  // The stored choice is the cloud; the job under test runs on webllm.
  stored = new Map([
    ["quiltor-assistant-engine", "cloud"],
    [
      "quiltor-assistant:welt",
      JSON.stringify([{ id: "entry", question: "Wer ist Ada?", applied: [], jobId }]),
    ],
  ]);
  vi.spyOn(quiltorClient.platform.preferences, "get").mockImplementation(
    (key) => stored.get(key) ?? null,
  );
  vi.spyOn(quiltorClient.platform.preferences, "set").mockImplementation((key, value) => {
    stored.set(key, value);
  });
  locks = stubJobLocks();
  order = [];
  polls = [];
  vi.spyOn(assistant, "wait").mockImplementation(
    (_id, signal) =>
      new Promise((resolve, reject) => {
        answerJob = resolve;
        signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }),
  );
  vi.spyOn(assistant, "jobStatus").mockImplementation(
    async (id) => ({ id, status: "running", engine: "webllm" }) as AssistantJobState,
  );
  vi.spyOn(assistant, "relayResume").mockImplementation(async (id) => {
    order.push(locks.held.has(`quiltor-relay:${id}`) ? "resume under lock" : "resume");
    return { kind: "ok", engine: { kind: "webllm" } };
  });
  vi.spyOn(assistant, "relayNext").mockImplementation((_id, _runner, signal) => {
    order.push("next");
    const next = polls.shift();
    if (next) return Promise.resolve(next);
    // A long poll: it ends with the loop.
    return new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
  });
  vi.spyOn(assistant, "relayAnswer").mockResolvedValue({ kind: "ok" });
  vi.spyOn(assistant, "cancelJob").mockResolvedValue({ id: jobId } as AssistantJobState);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const request: RelayNext = {
  kind: "request",
  request: {
    ticket: "t1",
    seq: 1,
    engine: { kind: "webllm" },
    payload: { messages: [] },
    limits: { maxOutputBytes: 262_144, answerBySeconds: 60 },
  },
};

function mount(initial: InstanceCapabilities | null = KNOWN) {
  let instance = initial;
  const view = renderHook(
    () =>
      useAssistantConversation({
        worldId: "welt",
        figures: { nodes: [], edges: [] },
        forcedChapterIds: [],
        onApply: () => ({ appliedIndices: [], skipped: [] }),
        onBeforeSend: async () => {},
        t: (key) => key,
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <CapabilitiesProvider value={instance} user={{ serverAi: false }}>
          {children}
        </CapabilitiesProvider>
      ),
    },
  );
  return {
    ...view,
    setInstance(next: InstanceCapabilities) {
      instance = next;
      view.rerender();
    },
  };
}

/** Lets everything that is already due happen. */
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 20)));

const runners = () => vi.mocked(assistant.relayResume).mock.calls.map((call) => call[1]);

describe("taking up an open client job", () => {
  it("asks under the lock, then works the job's own engine, not the one chosen now", async () => {
    polls = [request];
    mount();
    await waitFor(() => expect(assistant.relayAnswer).toHaveBeenCalled());
    expect(order.slice(0, 2)).toEqual(["resume under lock", "next"]);
    expect(engines.webllm).toHaveBeenCalledTimes(1);
    expect(engines.cloud).not.toHaveBeenCalled();
    expect(locks.asked).toEqual([`quiltor-relay:${jobId}`]);
    // One start, one name, on every request of it.
    expect(runners()[0]).toMatch(/^[A-Za-z0-9-]{1,64}$/);
    expect(
      vi.mocked(assistant.relayNext).mock.calls.every((call) => call[1] === runners()[0]),
    ).toBe(true);
  });

  it("leaves the job to the engine's own executor for taken-up jobs, if it has one (T-585)", async () => {
    engines.resumeWebllm = async () => ({
      error: { code: "engine_unavailable", detail: "page ended at work" },
    });
    polls = [request];
    mount();
    await waitFor(() => expect(assistant.relayAnswer).toHaveBeenCalled());
    expect(vi.mocked(assistant.relayAnswer).mock.calls[0][0]).toMatchObject({
      ticket: "t1",
      error: { code: "engine_unavailable", detail: "page ended at work" },
    });
    expect(engines.webllm).not.toHaveBeenCalled();
  });

  it("asks the server nothing while another tab holds the job, then takes it up once", async () => {
    const letGo = await locks.holdElsewhere(jobId);
    mount();
    await settle();
    expect(locks.asked).toEqual([`quiltor-relay:${jobId}`]);
    expect(assistant.relayResume).not.toHaveBeenCalled();
    expect(assistant.relayNext).not.toHaveBeenCalled();
    letGo();
    await waitFor(() => expect(assistant.relayNext).toHaveBeenCalled());
    expect(order).toEqual(["resume under lock", "next"]);
  });

  it.each(["cancel", "unmount", "answer"] as const)(
    "stops waiting for the lock on %s",
    async (how) => {
      const letGo = await locks.holdElsewhere(jobId);
      const view = mount();
      await waitFor(() => expect(locks.waiting(jobId)).toBe(1));
      await act(async () => {
        if (how === "cancel") view.result.current.cancel();
        else if (how === "unmount") view.unmount();
        else answerJob(reply);
      });
      await waitFor(() => expect(locks.waiting(jobId)).toBe(0));
      letGo();
      await settle();
      expect(assistant.relayResume).not.toHaveBeenCalled();
    },
  );

  it("ends without a word when the job was over once the lock came free", async () => {
    const letGo = await locks.holdElsewhere(jobId);
    vi.mocked(assistant.relayResume).mockResolvedValue({ kind: "ended", status: 410 });
    mount();
    await settle();
    letGo();
    await waitFor(() => expect(assistant.relayResume).toHaveBeenCalledTimes(1));
    await settle();
    expect(assistant.relayNext).not.toHaveBeenCalled();
    expect(history()[0].jobNotice).toBeUndefined();
    await waitFor(() => expect(locks.held.size).toBe(0));
  });

  it("takes it up under another name after a change of worlds, the first loop gone", async () => {
    let engineSignal: AbortSignal | undefined;
    // An engine that does not let itself be stopped, as while it loads a model.
    engines.webllm.mockImplementation((_payload, signal) => {
      engineSignal = signal;
      return new Promise(() => {});
    });
    polls = [request];
    const first = mount();
    await waitFor(() => expect(engineSignal).toBeDefined());
    first.unmount();
    expect(engineSignal?.aborted).toBe(true);
    await waitFor(() => expect(locks.held.size).toBe(0));

    mount();
    await waitFor(() => expect(assistant.relayResume).toHaveBeenCalledTimes(2));
    expect(runners()[1]).not.toBe(runners()[0]);
  });

  it("lets a replaced loop's late 410 go by, on the page that works the job now", async () => {
    // The server refuses the late resume of a loop another start has replaced (F-421-8). Here
    // the answer even arrives although the request was aborted.
    let refuseLate: () => void = () => {};
    vi.mocked(assistant.relayResume).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          refuseLate = () => resolve({ kind: "ended", status: 410 });
        }),
    );
    const first = mount();
    await waitFor(() => expect(assistant.relayResume).toHaveBeenCalledTimes(1));
    first.unmount();
    const second = mount();
    await waitFor(() => expect(assistant.relayNext).toHaveBeenCalledTimes(1));
    refuseLate();
    await settle();
    // The living loop goes on, says nothing, and the page may take the job up once more.
    expect(locks.held.size).toBe(1);
    expect(second.result.current.entries[0]).toMatchObject({ jobId });
    expect(second.result.current.entries[0].error).toBeUndefined();
    expect(second.result.current.entries[0].jobNotice).toBeUndefined();
    second.unmount();
    mount();
    await waitFor(() => expect(assistant.relayResume).toHaveBeenCalledTimes(3));
  });

  it("does nothing until the capabilities are known", async () => {
    const view = mount(null);
    await settle();
    // What stands in for them says nothing about browser engines.
    view.setInstance({ ...KNOWN, clientAi: undefined });
    await settle();
    expect(locks.asked).toEqual([]);
    expect(assistant.relayResume).not.toHaveBeenCalled();
    expect(assistant.relayAnswer).not.toHaveBeenCalled();

    view.setInstance(KNOWN);
    await waitFor(() => expect(assistant.relayNext).toHaveBeenCalled());
    // The capabilities are read again now and then; that is no new start.
    view.setInstance({ ...KNOWN });
    await settle();
    expect(assistant.relayResume).toHaveBeenCalledTimes(1);
  });

  it("answers engine_unavailable when this browser lacks the job's engine for certain", async () => {
    engines.available = ["cloud"];
    polls = [request];
    mount();
    await waitFor(() => expect(assistant.relayAnswer).toHaveBeenCalled());
    expect(vi.mocked(assistant.relayAnswer).mock.calls[0][0]).toEqual({
      ticket: "t1",
      seq: 1,
      error: { code: "engine_unavailable" },
    });
    expect(engines.cloud).not.toHaveBeenCalled();
  });

  it.each([
    ["a job of the server's own model", { status: "running", engine: "server" }],
    ["a server that names no engine", { status: "running" }],
    ["a job that is over", { status: "completed", engine: "webllm" }],
  ])("leaves %s alone: no lock, no question", async (_name, state) => {
    vi.mocked(assistant.jobStatus).mockImplementation(
      async (id) => ({ id, ...state }) as AssistantJobState,
    );
    mount();
    await settle();
    expect(assistant.jobStatus).toHaveBeenCalledTimes(1);
    expect(locks.asked).toEqual([]);
    expect(assistant.relayResume).not.toHaveBeenCalled();
  });

  it("starts nothing for a world left while the job was still being read", async () => {
    let answer: (job: AssistantJobState) => void = () => {};
    vi.mocked(assistant.jobStatus).mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const view = mount();
    await waitFor(() => expect(assistant.jobStatus).toHaveBeenCalled());
    view.unmount();
    answer({ id: jobId, status: "running", engine: "webllm" } as AssistantJobState);
    await settle();
    expect(locks.asked).toEqual([]);
  });

  it("reads the job again after a lost answer, and gives up on a refusal", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(assistant.jobStatus)
        .mockRejectedValueOnce(new TypeError("Failed to fetch"))
        .mockRejectedValueOnce(new ApplicationGatewayError("gone", "not_found"));
      mount();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(assistant.jobStatus).toHaveBeenCalledTimes(2);
      expect(assistant.relayResume).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("repeats a lost resume under the same name", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(assistant.relayResume).mockRejectedValueOnce(new TypeError("Failed to fetch"));
      mount();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(assistant.relayResume).toHaveBeenCalledTimes(2);
      expect(runners()[1]).toBe(runners()[0]);
      expect(assistant.relayNext).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks for nothing without Web Locks, and still waits for the answer", async () => {
    vi.stubGlobal("navigator", Object.create(navigator, { locks: { value: undefined } }));
    const view = mount();
    await settle();
    expect(assistant.relayResume).not.toHaveBeenCalled();
    expect(assistant.wait).toHaveBeenCalledTimes(1);
    await act(async () => answerJob(reply));
    expect(view.result.current.entries[0].reply?.message).toBe("Fertig.");
  });

  it("lets the lock go when the answer is there", async () => {
    mount();
    await waitFor(() => expect(assistant.relayNext).toHaveBeenCalled());
    expect(locks.held.size).toBe(1);
    await act(async () => answerJob(reply));
    await waitFor(() => expect(locks.held.size).toBe(0));
  });
});

describe("a job the server does not give this page", () => {
  const refuse = (status: number) =>
    vi.mocked(assistant.relayResume).mockResolvedValue({ kind: "ended", status });

  it.each([
    [404, "assistantJobOtherSession"],
    [403, "errorAssistantClientAiDisabled"],
    [410, undefined],
    [429, "assistantJobRestartedTooOften"],
  ])(
    "asks once on %s, also after a change of worlds, with the notice %s",
    async (status, notice) => {
      refuse(status);
      const first = mount();
      await waitFor(() => expect(assistant.relayResume).toHaveBeenCalledTimes(1));
      await settle();
      const [entry] = first.result.current.entries;
      expect(entry.jobNotice).toBe(notice);
      // Not an error: the job runs on and can be cancelled.
      expect(entry.error).toBeUndefined();
      expect(first.result.current.sending).toBe(true);
      expect(assistant.relayNext).not.toHaveBeenCalled();

      first.unmount();
      const again = mount();
      await settle();
      expect(assistant.relayResume).toHaveBeenCalledTimes(1);
      expect(again.result.current.entries[0].jobNotice).toBe(notice);
    },
  );

  it("can be cancelled, and the notice goes with the job", async () => {
    refuse(404);
    const { result } = mount();
    await waitFor(() =>
      expect(result.current.entries[0].jobNotice).toBe("assistantJobOtherSession"),
    );
    await act(async () => result.current.cancel());
    expect(assistant.cancelJob).toHaveBeenCalledWith(jobId);
    expect(result.current.entries[0]).toMatchObject({ error: "requestAborted" });
    expect(result.current.entries[0].jobNotice).toBeUndefined();
    expect(result.current.sending).toBe(false);
  });

  it("drops an earlier page's notice when this page takes the job up", async () => {
    stored.set(
      "quiltor-assistant:welt",
      JSON.stringify([{ ...history()[0], jobNotice: "assistantJobOtherSession" }]),
    );
    const { result } = mount();
    await waitFor(() => expect(assistant.relayNext).toHaveBeenCalled());
    expect(result.current.entries[0].jobNotice).toBeUndefined();
  });
});

describe("a job this conversation sent itself", () => {
  function sendOne() {
    stored.delete("quiltor-assistant:welt");
    vi.spyOn(assistant, "chat").mockImplementation(
      (_question, _history, signal, _chapters, _batch, _key, onJobCreated) =>
        new Promise((resolve, reject) => {
          answerJob = resolve;
          onJobCreated?.({ id: jobId, status: "running", engine: "cloud" } as AssistantJobState);
          signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const view = mount();
    act(() => void view.result.current.send(undefined, undefined, "Wer ist Ada?"));
    return view;
  }

  it("is never taken up again (F-421-7)", async () => {
    const { result } = sendOne();
    await waitFor(() => expect(assistant.relayNext).toHaveBeenCalled());
    expect(result.current.entries[0].jobId).toBe(jobId);
    await settle();
    expect(assistant.jobStatus).not.toHaveBeenCalled();
    expect(assistant.relayResume).not.toHaveBeenCalled();
    expect(locks.asked).toEqual([`quiltor-relay:${jobId}`]);
    expect(locks.held.size).toBe(1);
    await act(async () => answerJob(reply));
    await waitFor(() => expect(locks.held.size).toBe(0));
  });

  it.each(["cancel", "unmount"] as const)("lets its lock go on %s", async (how) => {
    const view = sendOne();
    await waitFor(() => expect(locks.held.size).toBe(1));
    await act(async () => (how === "cancel" ? view.result.current.cancel() : view.unmount()));
    await waitFor(() => expect(locks.held.size).toBe(0));
  });

  it("falls silent when the page is left, and goes on when it is shown again", async () => {
    let cutOff: (result: ClientEngineResult) => void = () => {};
    engines.cloud.mockImplementation(
      () =>
        new Promise((resolve) => {
          cutOff = resolve;
        }),
    );
    polls = [request];
    sendOne();
    await waitFor(() => expect(engines.cloud).toHaveBeenCalled());
    window.dispatchEvent(new Event("pagehide"));
    // Leaving cuts the engine's own request off; that is not the job's failure.
    cutOff({ error: { code: "engine_unavailable", detail: "network" } });
    await settle();
    expect(assistant.relayAnswer).not.toHaveBeenCalled();
    expect(locks.held.size).toBe(0);

    await act(async () => {
      window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
    });
    await settle();
    expect(assistant.relayResume).not.toHaveBeenCalled();
    await act(async () => {
      window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    });
    await waitFor(() => expect(assistant.relayResume).toHaveBeenCalledTimes(1));
  });

  it("runs without a lock where there are none", async () => {
    vi.stubGlobal("navigator", Object.create(navigator, { locks: { value: undefined } }));
    sendOne();
    await waitFor(() => expect(assistant.relayNext).toHaveBeenCalled());
  });

  it("goes on without a lock on a page shown again, with its own job only (F-421-13)", async () => {
    vi.stubGlobal("navigator", Object.create(navigator, { locks: { value: undefined } }));
    const showAgain = () =>
      act(async () => {
        window.dispatchEvent(new Event("pagehide"));
        window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
      });
    const own = sendOne();
    await waitFor(() => expect(assistant.relayNext).toHaveBeenCalledTimes(1));
    await showAgain();
    await waitFor(() => expect(assistant.relayNext).toHaveBeenCalledTimes(2));
    expect(assistant.relayResume).toHaveBeenCalledTimes(1);
    // And again, the job by now one this page took up.
    await showAgain();
    await waitFor(() => expect(assistant.relayNext).toHaveBeenCalledTimes(3));
    own.unmount();

    // The same job on a page that did not send it: another tab may be working it.
    mount();
    await settle();
    await showAgain();
    await settle();
    expect(assistant.relayResume).toHaveBeenCalledTimes(2);
  });

  it("runs where the browser refuses the lock itself", async () => {
    const locked = { request: vi.fn().mockRejectedValue(new DOMException("no", "SecurityError")) };
    vi.stubGlobal("navigator", Object.create(navigator, { locks: { value: locked } }));
    sendOne();
    await waitFor(() => expect(assistant.relayNext).toHaveBeenCalledTimes(1));
  });
});

describe("leaving the world while the job is waited for (T-503)", () => {
  it("stops waiting and keeps the job in the history", async () => {
    let waitSignal: AbortSignal | undefined;
    vi.mocked(assistant.wait).mockImplementation(
      (_id, signal) =>
        new Promise((_resolve, reject) => {
          waitSignal = signal;
          signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const view = mount();
    await waitFor(() => expect(waitSignal).toBeDefined());
    view.unmount();
    await settle();
    // A wait that outlives its world asks without one and loses the job on the 400.
    expect(waitSignal?.aborted).toBe(true);
    expect(history()[0].jobId).toBe(jobId);
    expect(history()[0].error).toBeUndefined();
  });

  it("leaves the job itself running on the server", async () => {
    const view = mount();
    await waitFor(() => expect(assistant.wait).toHaveBeenCalled());
    view.unmount();
    await settle();
    expect(assistant.cancelJob).not.toHaveBeenCalled();
  });

  it("still records a refusal that comes while the world is open (D-598)", async () => {
    vi.mocked(assistant.wait).mockRejectedValue(
      new ApplicationGatewayError("refused", "invalid_request"),
    );
    mount();
    await waitFor(() => expect(history()[0].error).toBeDefined());
    expect(history()[0].jobId).toBeUndefined();
  });
});

describe("leaving the world during a fresh send (T-503-2)", () => {
  type OnCreated = (job: AssistantJobState) => void;
  let chatSignal: AbortSignal | undefined;
  let chatKeys: string[];
  let created: OnCreated | undefined;

  beforeEach(() => {
    stored.set("quiltor-assistant:welt", "[]");
    chatSignal = undefined;
    chatKeys = [];
    created = undefined;
    vi.spyOn(assistant, "chat").mockImplementation(
      (_question, _history, signal, _chapters, _batch, key, onJobCreated) => {
        chatSignal = signal;
        chatKeys.push(key ?? "");
        created = onJobCreated as OnCreated | undefined;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        });
      },
    );
  });

  it("keeps a job the server named and waits for it again on return", async () => {
    const view = mount();
    act(() => {
      void view.result.current.send(undefined, undefined, "Wer ist Ada?");
    });
    await waitFor(() => expect(created).toBeDefined());
    act(() => created?.({ id: "job-sent", status: "queued" } as AssistantJobState));
    view.unmount();
    await settle();
    expect(chatSignal?.aborted).toBe(true);
    expect(assistant.cancelJob).not.toHaveBeenCalled();
    expect(history()[0].jobId).toBe("job-sent");
    expect(history()[0].error).toBeUndefined();

    mount();
    await waitFor(() =>
      expect(assistant.wait).toHaveBeenCalledWith(
        "job-sent",
        expect.anything(),
        expect.any(Function),
      ),
    );
  });

  it("keeps the request key of a send left before its job was named, and says so", async () => {
    const view = mount();
    act(() => {
      void view.result.current.send(undefined, undefined, "Wer ist Ada?");
    });
    await waitFor(() => expect(chatSignal).toBeDefined());
    view.unmount();
    await settle();
    expect(chatSignal?.aborted).toBe(true);
    const key = history()[0].requestId;
    expect(key).toBeTruthy();
    expect(history()[0].error).toBeUndefined();

    const back = mount();
    await waitFor(() => expect(history()[0].error).toBe("assistantLeftBeforeAnswer"));
    expect(history()[0].requestId).toBe(key);
    act(() => {
      void back.result.current.send(history()[0].id);
    });
    await waitFor(() => expect(chatKeys).toHaveLength(2));
    expect(chatKeys[1]).toBe(key);
  });

  it("names the retry button as it is labelled, in German and English", () => {
    expect(de.assistantLeftBeforeAnswer).toContain(`„${de.retry}“`);
    expect(en.assistantLeftBeforeAnswer).toContain(`“${en.retry}”`);
  });

  it("still records a refusal of a send while the world is open (D-598)", async () => {
    vi.mocked(assistant.chat).mockRejectedValue(
      new ApplicationGatewayError("refused", "invalid_request"),
    );
    const view = mount();
    await act(() => view.result.current.send(undefined, undefined, "Wer ist Ada?"));
    await waitFor(() => expect(history()[0].error).toBeDefined());
    expect(history()[0].error).not.toBe("assistantLeftBeforeAnswer");
  });
});

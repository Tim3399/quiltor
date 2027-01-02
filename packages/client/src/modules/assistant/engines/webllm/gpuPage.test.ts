import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetGpuPage, gpuAnswer, gpuOccasion, gpuSeen, gpuSnapshot, watchGpu } from "./gpuPage";
import { createGpuWatch } from "./gpuReturn";
import { ASK_LIMIT_MS, currentGpuState, GPU_RETURN_LIMIT_MS, type GpuState } from "./webgpu";

vi.mock("./webgpu", async (original) => ({
  ...(await original<typeof import("./webgpu")>()),
  currentGpuState: vi.fn(),
}));

let gpu: GpuState = "missing";
const asked = () => vi.mocked(currentGpuState).mock.calls.length;

beforeEach(() => {
  gpu = "missing";
  vi.mocked(currentGpuState).mockReset();
  vi.mocked(currentGpuState).mockImplementation(async () => gpu);
});

afterEach(() => {
  forgetGpuPage();
  vi.useRealTimers();
});

describe("whether this page ever had a GPU (T-448, F-448-1)", () => {
  it("waits for a question that is still open instead of reading it as no", async () => {
    let answer: (state: GpuState) => void = () => {};
    vi.mocked(currentGpuState).mockImplementation(
      () => new Promise((resolve) => (answer = resolve)),
    );
    const stop = watchGpu();
    let seen: boolean | null = null;
    void gpuSeen().then((value) => (seen = value));
    await Promise.resolve();
    expect(seen).toBeNull();
    answer("ready");
    await vi.waitFor(() => expect(seen).toBe(true));
    expect(asked()).toBe(1);
    stop();
  });

  it("waits for a question asked again while the GPU was missing", async () => {
    vi.useFakeTimers();
    const stop = watchGpu();
    await vi.advanceTimersByTimeAsync(0);
    let answer: (state: GpuState) => void = () => {};
    vi.mocked(currentGpuState).mockImplementation(
      () => new Promise((resolve) => (answer = resolve)),
    );
    await vi.advanceTimersByTimeAsync(15_000);
    expect(asked()).toBe(2);
    let seen: boolean | null = null;
    void gpuSeen().then((value) => (seen = value));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toBeNull();
    answer("ready");
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toBe(true);
    stop();
  });

  it("asks by itself when nobody asked yet", async () => {
    gpu = "ready";
    expect(await gpuSeen()).toBe(true);
    expect(asked()).toBe(1);
    expect(await gpuSeen()).toBe(true);
    expect(asked()).toBe(1);
  });

  it("waits for a GPU that came back after the page loaded without one and is lost again", async () => {
    vi.useFakeTimers();
    const stop = watchGpu();
    await vi.advanceTimersByTimeAsync(0);
    expect(gpuSnapshot()).toBe("missing");
    gpu = "ready";
    await vi.advanceTimersByTimeAsync(15_000);
    expect(gpuSnapshot()).toBe("ready");
    // Lost again before the first run: not "never", but a wait like any other loss.
    gpu = "missing";
    const watch = createGpuWatch({ state: async () => gpu });
    const signal = new AbortController().signal;
    let result: string | null = null;
    void watch.back(signal, Number.POSITIVE_INFINITY).then((value) => (result = value));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(result).toBeNull();
    gpu = "ready";
    await vi.advanceTimersByTimeAsync(3_000);
    expect(result).toBe("returned");
    stop();
  });
});

describe("opening the assistant asks while the GPU is missing (T-448)", () => {
  it("asks on opening, at most once in 5 s, and not without a watch", async () => {
    vi.useFakeTimers();
    gpuOccasion();
    expect(asked()).toBe(0);
    const stop = watchGpu();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(asked()).toBe(1);
    gpuOccasion();
    await vi.advanceTimersByTimeAsync(0);
    gpuOccasion();
    await vi.advanceTimersByTimeAsync(0);
    expect(asked()).toBe(2);
    stop();
  });

  it("does not ask once the GPU is there", async () => {
    gpu = "ready";
    const stop = watchGpu();
    await vi.waitFor(() => expect(gpuSnapshot()).toBe("ready"));
    gpuOccasion();
    expect(asked()).toBe(1);
    stop();
  });
});

describe("a question the browser does not answer (T-585)", () => {
  it("ends as silent after the limit, and a late answer still counts", async () => {
    vi.useFakeTimers();
    let answer: (state: GpuState) => void = () => {};
    vi.mocked(currentGpuState).mockImplementation(
      () => new Promise((resolve) => (answer = resolve)),
    );
    const stop = watchGpu();
    let told: GpuState | null = null;
    void gpuAnswer().then((state) => (told = state));
    await vi.advanceTimersByTimeAsync(ASK_LIMIT_MS - 1);
    expect([gpuSnapshot(), told]).toEqual([null, null]);
    await vi.advanceTimersByTimeAsync(1);
    expect([gpuSnapshot(), told]).toEqual(["silent", "silent"]);
    answer("small");
    await vi.advanceTimersByTimeAsync(0);
    expect(gpuSnapshot()).toBe("small");
    expect(asked()).toBe(1);
    stop();
  });

  it("is not read as a page without a GPU by a ticket that waits (F-576-6)", async () => {
    vi.useFakeTimers();
    vi.mocked(currentGpuState).mockImplementation(() => new Promise(() => {}));
    const stop = watchGpu();
    let seen: boolean | null | undefined;
    void gpuSeen().then((value) => (seen = value));
    await vi.advanceTimersByTimeAsync(ASK_LIMIT_MS);
    expect(seen).toBeNull();
    // The ticket's own watch, with the page's real answer about an earlier adapter.
    const ended = vi.fn();
    void createGpuWatch().back(new AbortController().signal, Number.POSITIVE_INFINITY).then(ended);
    await vi.advanceTimersByTimeAsync(2 * ASK_LIMIT_MS);
    expect(ended).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(GPU_RETURN_LIMIT_MS + 2 * ASK_LIMIT_MS);
    expect(ended).toHaveBeenCalledExactlyOnceWith("silent");
    stop();
  });

  it("asks again after a question that was lost, and keeps the GPU it found (T-676)", async () => {
    vi.useFakeTimers();
    const stop = watchGpu();
    await vi.advanceTimersByTimeAsync(0);
    let old: (state: GpuState) => void = () => {};
    vi.mocked(currentGpuState).mockImplementationOnce(
      () => new Promise((resolve) => (old = resolve)),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    gpuOccasion();
    expect(asked()).toBe(2);
    gpu = "ready";
    await vi.advanceTimersByTimeAsync(ASK_LIMIT_MS - 1);
    gpuOccasion();
    // Still within its limit: no second question beside it.
    expect(asked()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    gpuOccasion();
    await vi.advanceTimersByTimeAsync(0);
    expect(asked()).toBe(3);
    expect(gpuSnapshot()).toBe("ready");
    old("missing");
    await vi.advanceTimersByTimeAsync(0);
    expect(gpuSnapshot()).toBe("ready");
    stop();
  });

  it("keeps the limit of a newer question when the lost one answers (F-676s3-2)", async () => {
    vi.useFakeTimers();
    const stop = watchGpu();
    await vi.advanceTimersByTimeAsync(5_000);
    const answers: ((state: GpuState) => void)[] = [];
    vi.mocked(currentGpuState).mockImplementation(
      () => new Promise((resolve) => answers.push(resolve)),
    );
    gpuOccasion();
    await vi.advanceTimersByTimeAsync(ASK_LIMIT_MS);
    gpuOccasion();
    expect(answers).toHaveLength(2);
    let seen: boolean | null | undefined;
    void gpuSeen().then((value) => (seen = value));
    answers[0]("missing");
    await vi.advanceTimersByTimeAsync(ASK_LIMIT_MS - 1);
    expect(seen).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(seen).toBe(false);
    stop();
  });

  it("leaves a GPU that was missing before missing", async () => {
    vi.useFakeTimers();
    const stop = watchGpu();
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(currentGpuState).mockImplementation(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(15_000 + ASK_LIMIT_MS);
    expect(asked()).toBe(2);
    expect(gpuSnapshot()).toBe("missing");
    stop();
  });
});

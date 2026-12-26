import { describe, expect, it, vi } from "vitest";
import { createResumeExecutor, RUN_INTERRUPTED, TOO_LITTLE_MEMORY } from "./resumeExecutor";
import type { GpuState } from "./webgpu";

const DONE = { content: "{}", finishReason: "stop" as const };

function resumed(gpu: GpuState, interrupted: boolean) {
  const execute = vi.fn(async () => DONE);
  const executor = createResumeExecutor(
    { execute },
    { check: async () => interrupted },
    async () => gpu,
  );
  return { execute, answer: executor.execute({}, new AbortController().signal) };
}

describe("a job an earlier page left open (T-585)", () => {
  it("does not load the model again after the page ended at work", async () => {
    const { execute, answer } = resumed("ready", true);
    expect(await answer).toEqual({
      error: { code: "engine_unavailable", detail: RUN_INTERRUPTED },
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not load it where it does not fit", async () => {
    const { execute, answer } = resumed("small", false);
    expect(await answer).toEqual({
      error: { code: "engine_unavailable", detail: TOO_LITTLE_MEMORY },
    });
    expect(execute).not.toHaveBeenCalled();
  });

  // A GPU that is away after a driver reset is waited for by the executor itself (T-433).
  it.each(["ready", "missing", "silent"] as const)(
    "works on with a GPU that is %s",
    async (gpu) => {
      const { execute, answer } = resumed(gpu, false);
      expect(await answer).toEqual(DONE);
      expect(execute).toHaveBeenCalledTimes(1);
    },
  );
});

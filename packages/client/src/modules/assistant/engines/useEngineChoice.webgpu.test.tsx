import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { quiltorClient } from "../../../platform";
import { CapabilitiesProvider, type InstanceCapabilities } from "../../../shared/capabilities";
import type { ClientEngineSlots } from "./registry";
import { useEngineChoice } from "./useEngineChoice";
import { forgetGpuPage } from "./webllm/gpuPage";
import { currentGpuState, type GpuState } from "./webllm/webgpu";

vi.mock("./webllm/webgpu", async (original) => ({
  ...(await original<typeof import("./webllm/webgpu")>()),
  currentGpuState: vi.fn(),
}));

const SLOTS: ClientEngineSlots = {
  webllm: { executor: { execute: vi.fn() }, wire: () => ({ kind: "webllm", grammar: true }) },
};
const HOSTED: InstanceCapabilities = {
  multiUser: true,
  signOut: false,
  deviceSync: true,
  clientAi: true,
};

let gpu: GpuState = "missing";
const asked = () => vi.mocked(currentGpuState).mock.calls.length;

function provider(instance: InstanceCapabilities | null, serverAi = false) {
  return ({ children }: { children: ReactNode }) => (
    <CapabilitiesProvider value={instance} user={{ serverAi }}>
      {children}
    </CapabilitiesProvider>
  );
}

function setVisibility(state: "visible" | "hidden") {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
  document.dispatchEvent(new Event("visibilitychange"));
}

const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  gpu = "missing";
  vi.mocked(currentGpuState).mockReset();
  vi.mocked(currentGpuState).mockImplementation(async () => gpu);
});

afterEach(() => {
  forgetGpuPage();
  vi.restoreAllMocks();
  vi.useRealTimers();
  quiltorClient.platform.preferences.remove("quiltor-assistant-engine");
});

describe("the in-browser engine needs a hardware WebGPU adapter (T-61 part 7)", () => {
  it("offers it once the probe finds one", async () => {
    gpu = "ready";
    const { result } = renderHook(() => useEngineChoice(false, SLOTS), {
      wrapper: provider(HOSTED),
    });
    await waitFor(() => expect(result.current.available).toEqual(["webllm"]));
  });

  it("offers it while the browser owes an answer beyond the limit (T-585)", async () => {
    gpu = "silent";
    const { result } = renderHook(() => useEngineChoice(false, SLOTS), {
      wrapper: provider(HOSTED),
    });
    await waitFor(() => expect(result.current.available).toEqual(["webllm"]));
    expect(result.current.unsendable).toBe(false);
  });

  it("holds every request back until the device was checked (T-585)", async () => {
    vi.mocked(currentGpuState).mockImplementation(() => new Promise(() => {}));
    quiltorClient.platform.preferences.set("quiltor-assistant-engine", "webllm");
    for (const serverAi of [true, false]) {
      const { result } = renderHook(() => useEngineChoice(false, SLOTS), {
        wrapper: provider(HOSTED, serverAi),
      });
      expect(result.current.current().unsendable).toBe(true);
    }
  });

  it("names too little memory as the reason, and leaves the server AI usable (T-585)", async () => {
    gpu = "small";
    const { result } = renderHook(() => useEngineChoice(false, SLOTS), {
      wrapper: provider(HOSTED, true),
    });
    await waitFor(() => expect(result.current.tooLittleMemory).toBe(true));
    expect(result.current.browserUnsupported).toBe(true);
    expect(result.current.available).toEqual(["server"]);
    expect(result.current.current()).toMatchObject({ engine: "server", unsendable: false });
  });

  it.each(["missing", "software", "none", "small"] as const)(
    "does not offer it when %s",
    async (state) => {
      gpu = state;
      const { result } = renderHook(() => useEngineChoice(false, SLOTS), {
        wrapper: provider(HOSTED),
      });
      await waitFor(() => expect(result.current.browserUnsupported).toBe(true));
      expect(result.current.available).toEqual([]);
      expect(result.current.current().unsendable).toBe(true);
    },
  );
});

describe("a GPU that comes back is offered again (T-448)", () => {
  it.each([
    ["the tab becomes visible again", async () => setVisibility("visible")],
    ["15 s have passed", async () => tick(15_000)],
    ["130 s have passed", async () => tick(130_000)],
  ])("offers it to every caller at once when %s", async (_, occasion) => {
    vi.useFakeTimers();
    const wrapper = provider(HOSTED);
    const hooks = [1, 2, 3].map(() => renderHook(() => useEngineChoice(false, SLOTS), { wrapper }));
    await tick(0);
    expect(asked()).toBe(1);
    expect(hooks.map((hook) => hook.result.current.available)).toEqual([[], [], []]);
    gpu = "ready";
    // Beyond the 5 s an event waits for, so the first question does not keep it back.
    if (_ === "the tab becomes visible again") await tick(5_000);
    await occasion();
    await tick(0);
    expect(hooks.map((hook) => hook.result.current.available)).toEqual([
      ["webllm"],
      ["webllm"],
      ["webllm"],
    ]);
    expect(hooks.every((hook) => !hook.result.current.browserUnsupported)).toBe(true);
  });

  it("asks twice after the first answer and then never again by itself", async () => {
    vi.useFakeTimers();
    renderHook(() => useEngineChoice(false, SLOTS), { wrapper: provider(HOSTED) });
    await tick(0);
    expect(asked()).toBe(1);
    await tick(15_000);
    expect(asked()).toBe(2);
    await tick(115_000);
    expect(asked()).toBe(3);
    await tick(3_600_000);
    expect(asked()).toBe(3);
  });

  it("keeps asking while the assistant is closed but mounted", async () => {
    vi.useFakeTimers();
    // The hook stands for the closed drawer: mounted, nothing opened.
    renderHook(() => useEngineChoice(false, SLOTS), { wrapper: provider(HOSTED) });
    await tick(15_000);
    expect(asked()).toBe(2);
  });

  it("does not ask from a hidden tab; coming back asks instead", async () => {
    vi.useFakeTimers();
    renderHook(() => useEngineChoice(false, SLOTS), { wrapper: provider(HOSTED) });
    await tick(0);
    setVisibility("hidden");
    await tick(3_600_000);
    expect(asked()).toBe(1);
    setVisibility("visible");
    await tick(0);
    expect(asked()).toBe(2);
  });

  it("asks at most once in 5 s for events", async () => {
    vi.useFakeTimers();
    renderHook(() => useEngineChoice(false, SLOTS), { wrapper: provider(HOSTED) });
    await tick(0);
    setVisibility("visible");
    setVisibility("visible");
    await tick(0);
    expect(asked()).toBe(1);
    await tick(5_000);
    setVisibility("visible");
    await tick(0);
    expect(asked()).toBe(2);
  });

  it("asks one question at a time, however many callers mount", async () => {
    let answer: (state: GpuState) => void = () => {};
    vi.mocked(currentGpuState).mockImplementation(
      () => new Promise((resolve) => (answer = resolve)),
    );
    const wrapper = provider(HOSTED);
    const hooks = [1, 2, 3].map(() => renderHook(() => useEngineChoice(false, SLOTS), { wrapper }));
    expect(asked()).toBe(1);
    await act(async () => answer("ready"));
    expect(hooks[2].result.current.available).toEqual(["webllm"]);
  });

  it.each(["software", "none", "ready"] as const)("does not ask again after %s", async (state) => {
    vi.useFakeTimers();
    gpu = state;
    renderHook(() => useEngineChoice(false, SLOTS), { wrapper: provider(HOSTED) });
    await tick(5_000);
    setVisibility("visible");
    await tick(3_600_000);
    expect(asked()).toBe(1);
  });

  it("clears its clock and listener when the last caller goes", async () => {
    vi.useFakeTimers();
    const hook = renderHook(() => useEngineChoice(false, SLOTS), { wrapper: provider(HOSTED) });
    await tick(0);
    hook.unmount();
    expect(vi.getTimerCount()).toBe(0);
    setVisibility("visible");
    await tick(3_600_000);
    expect(asked()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("only where the browser engine could be offered is the GPU asked (T-448)", () => {
  it.each([
    ["the server does not offer it", { ...HOSTED, clientAi: false }, SLOTS],
    ["the server says nothing about it", { ...HOSTED, clientAi: undefined }, SLOTS],
    ["the computer is her own", { ...HOSTED, assistantInstall: true }, SLOTS],
    ["the capabilities are not loaded", null, SLOTS],
    ["no browser engine is built in", HOSTED, {}],
  ])("asks nothing when %s", async (_, instance, slots) => {
    vi.useFakeTimers();
    renderHook(() => useEngineChoice(false, slots), { wrapper: provider(instance) });
    await tick(3_600_000);
    expect(asked()).toBe(0);
  });

  it("asks once the capabilities arrive after the first render (F-448-1)", async () => {
    gpu = "ready";
    let instance: InstanceCapabilities | null = null;
    const wrapper = ({ children }: { children: ReactNode }) => provider(instance)({ children });
    const hook = renderHook(() => useEngineChoice(false, SLOTS), { wrapper });
    await act(async () => {});
    expect(asked()).toBe(0);
    instance = HOSTED;
    hook.rerender();
    await waitFor(() => expect(hook.result.current.available).toEqual(["webllm"]));
    expect(asked()).toBe(1);
  });
});

describe("the choice after the GPU came back (T-448)", () => {
  const back = async (stored: string | null, serverAi: boolean) => {
    vi.useFakeTimers();
    if (stored) quiltorClient.platform.preferences.set("quiltor-assistant-engine", stored);
    const hook = renderHook(() => useEngineChoice(true, SLOTS), {
      wrapper: provider(HOSTED, serverAi),
    });
    await tick(0);
    const before = { engine: hook.result.current.engine, blocked: hook.result.current.blocked };
    gpu = "ready";
    await tick(15_000);
    return { before, after: hook.result.current };
  };

  it("lets a stored browser choice run again", async () => {
    const { before, after } = await back("webllm", true);
    expect(before).toEqual({ engine: "webllm", blocked: true });
    expect(after.engine).toBe("webllm");
    expect(after.blocked).toBe(false);
  });

  it("keeps a stored server choice", async () => {
    const { after } = await back("server", true);
    expect(after.engine).toBe("server");
  });

  it("keeps the server AI for someone with premium who never chose", async () => {
    const { after } = await back(null, true);
    expect(after.engine).toBe("server");
    expect(after.available).toEqual(["server", "webllm"]);
  });

  it("makes the browser engine the one for someone without premium", async () => {
    const { before, after } = await back(null, false);
    expect(before.engine).not.toBe("webllm");
    expect(after.engine).toBe("webllm");
  });
});

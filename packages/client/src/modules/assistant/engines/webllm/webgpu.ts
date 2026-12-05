// Whether this browser can run the in-browser engine (T-61 part 7), checked the way the T-54
// measurement page does (tools/evaluation/browser-inference/index.html).

type AdapterInfo = {
  vendor?: string;
  architecture?: string;
  description?: string;
  isFallbackAdapter?: boolean;
};

type GpuAdapter = {
  info?: AdapterInfo;
  isFallbackAdapter?: boolean;
  requestAdapterInfo?: () => Promise<AdapterInfo>;
};

export type GpuLike = {
  requestAdapter(options?: { powerPreference?: "high-performance" }): Promise<GpuAdapter | null>;
};

// A software adapter runs WebGPU on the CPU, where a 4B model never finishes: it counts as none.
const SOFTWARE = /swiftshader|llvmpipe|lavapipe|warp|basic render|software|\bcpu\b/i;

/** What the browser offers now: no WebGPU at all, no adapter, a software one or a hardware one. */
export type GpuState = "none" | "missing" | "software" | "ready";

async function gpuState(gpu: GpuLike | undefined): Promise<GpuState> {
  if (!gpu) return "none";
  try {
    // The preference WebLLM itself uses, so the check sees the adapter that will compute.
    const adapter = await gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) return "missing";
    const info = adapter.info ?? (await adapter.requestAdapterInfo?.()) ?? {};
    if (info.isFallbackAdapter === true || adapter.isFallbackAdapter === true) return "software";
    const named = [info.vendor, info.architecture, info.description].filter(Boolean).join(" ");
    return SOFTWARE.test(named) ? "software" : "ready";
  } catch {
    return "missing";
  }
}

/** True only for a hardware adapter; no WebGPU, no adapter or a software one is false. */
export async function probeWebGpu(gpu: GpuLike | undefined): Promise<boolean> {
  return (await gpuState(gpu)) === "ready";
}

function pageGpu(): GpuLike | undefined {
  return typeof navigator === "undefined" ? undefined : (navigator as { gpu?: GpuLike }).gpu;
}

/** This page's GPU right now, asked anew every time (T-433). */
export function currentGpuState(): Promise<GpuState> {
  return gpuState(pageGpu());
}

// After a driver reset Chromium may refuse this host a GPU for two minutes (T-433). PLACEHOLDERS,
// derived from Chromium's source and not measured: phase 2 sets them, here for gpuReturn and the
// page's state alike (T-448).

/** Chromium forgets a reset after 120 s; with a reserve, longer than that is not the refusal. */
export const GPU_RETURN_LIMIT_MS = 130_000;
/** Where only the device was lost the GPU is back within seconds. */
export const QUICK_MS = 15_000;

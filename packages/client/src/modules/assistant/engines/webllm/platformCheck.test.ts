import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type Device,
  MIN_BINDING_BYTES,
  MIN_BUFFER_BYTES,
  MIN_STORAGE_BUFFERS,
  type PlatformVerdict,
  platformVerdict,
} from "./platformCheck";
import { type GpuLimits, gpuState } from "./webgpu";

const GB = 1 << 30;
const PC: Device = {
  userAgent: "Mozilla/5.0 (Windows NT 10.0)",
  maxTouchPoints: 0,
  shortSide: 1080,
};
const TOUCH_PC: Device = { ...PC, maxTouchPoints: 10 };
const MAC: Device = { userAgent: "Mozilla/5.0 (Macintosh)", maxTouchPoints: 0, shortSide: 600 };
const IPHONE: Device = { userAgent: "Mozilla/5.0 (iPhone)", maxTouchPoints: 5, shortSide: 393 };
const DESKTOP_IPHONE: Device = { ...IPHONE, userAgent: MAC.userAgent };
const IPAD: Device = { userAgent: MAC.userAgent, maxTouchPoints: 5, shortSide: 744 };
const FULL: GpuLimits = { maxBufferSize: GB, maxStorageBufferBindingSize: GB };

afterEach(() => vi.unstubAllGlobals());

const offering = (limits?: GpuLimits, info = { vendor: "apple" }) => ({
  requestAdapter: async () => ({ info, limits }),
});

describe("whether this device can run the shipped model (T-585)", () => {
  it.each<[string, Parameters<typeof gpuState>[0], Device, PlatformVerdict]>([
    ["no navigator.gpu", undefined, PC, "no-webgpu"],
    ["no adapter", { requestAdapter: async () => null }, PC, "no-webgpu"],
    [
      "a refused question",
      { requestAdapter: () => Promise.reject(new Error("x")) },
      PC,
      "no-webgpu",
    ],
    ["a software adapter", offering(FULL, { vendor: "swiftshader" }), PC, "no-webgpu"],
    ["enough of both limits", offering(FULL), PC, "ok"],
    ["a touch screen on a PC", offering(FULL), TOUCH_PC, "ok"],
    ["a Mac with a small window screen", offering(FULL), MAC, "ok"],
    [
      "the smallest limits that do",
      offering({ maxBufferSize: MIN_BUFFER_BYTES, maxStorageBufferBindingSize: MIN_BINDING_BYTES }),
      PC,
      "ok",
    ],
    [
      "a buffer one byte too small",
      offering({ ...FULL, maxBufferSize: MIN_BUFFER_BYTES - 1 }),
      PC,
      "too-little-memory",
    ],
    [
      "a binding one byte too small",
      offering({ ...FULL, maxStorageBufferBindingSize: MIN_BINDING_BYTES - 1 }),
      PC,
      "too-little-memory",
    ],
    [
      "one storage buffer per stage too few (Firefox on macOS)",
      offering({ ...FULL, maxStorageBuffersPerShaderStage: 9 }),
      MAC,
      "gpu-too-limited",
    ],
    [
      "just enough storage buffers per stage",
      offering({ ...FULL, maxStorageBuffersPerShaderStage: MIN_STORAGE_BUFFERS }),
      PC,
      "ok",
    ],
    ["an adapter that names no limits", offering(undefined), PC, "ok"],
    ["an iPhone with enough limits", offering(FULL), IPHONE, "too-little-memory"],
    ["an iPhone asking for desktop pages", offering(FULL), DESKTOP_IPHONE, "too-little-memory"],
    ["an iPad with enough limits", offering(FULL), IPAD, "ok"],
    [
      "an iPad with too little",
      offering({ ...FULL, maxStorageBufferBindingSize: GB / 2 }),
      IPAD,
      "too-little-memory",
    ],
  ])("%s", async (_name, gpu, device, verdict) => {
    expect(platformVerdict(await gpuState(gpu, device))).toBe(verdict);
  });

  it.each([
    ["an iPhone", IPHONE.userAgent, { width: 393, height: 852 }],
    ["an iPhone on its side", IPHONE.userAgent, { width: 852, height: 393 }],
    ["an iPhone asking for desktop pages", MAC.userAgent, { width: 393, height: 852 }],
    ["the same on its side", MAC.userAgent, { width: 852, height: 393 }],
  ])("reads the page's own device: %s", async (_name, userAgent, screen) => {
    vi.stubGlobal("navigator", { userAgent, maxTouchPoints: 5 });
    vi.stubGlobal("screen", screen);
    expect(await gpuState(offering(FULL))).toBe("small");
  });

  it("reads an iPad's and a Mac's own screen as no iPhone", async () => {
    vi.stubGlobal("navigator", { userAgent: MAC.userAgent, maxTouchPoints: 5 });
    vi.stubGlobal("screen", { width: 744, height: 1133 });
    expect(await gpuState(offering(FULL))).toBe("ready");
    vi.stubGlobal("navigator", { userAgent: MAC.userAgent, maxTouchPoints: 0 });
    vi.stubGlobal("screen", { width: 393, height: 852 });
    expect(await gpuState(offering(FULL))).toBe("ready");
  });

  it("holds nothing back while the browser has not answered", () => {
    expect(platformVerdict("silent")).toBe("unknown");
  });
});

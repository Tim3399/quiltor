import type { GpuLimits, GpuState } from "./webgpu";

// Whether this device can run the shipped model at all (T-585), decided before a request is sent
// or the download is offered: a page that tries beyond its memory is ended by the browser.

/**
 * What web-llm 0.2.86 asks of the adapter (lib/index.js:4775-4808). It wants 1 GB in one buffer
 * and takes 256 MB; it wants 1 GB in one binding and else takes 128 MB. The model's embedding is
 * one buffer of 185.5 MiB bound whole (151936 x 2560 weights at 4 bits), so with the smaller
 * binding the model cannot run: the 1 GB is a condition here, not a wish.
 */
export const MIN_BUFFER_BYTES = 1 << 28;
export const MIN_BINDING_BYTES = 1 << 30;
/**
 * web-llm 0.2.86 refuses to load where a shader stage takes fewer storage buffers
 * (lib/index.js:4815-4819); WebGPU's default is 8, and Firefox on macOS offers 9 (D-585-1).
 */
export const MIN_STORAGE_BUFFERS = 10;

export type Device = {
  userAgent: string;
  maxTouchPoints: number;
  /** The shorter side of the screen in CSS pixels; turning the device does not change it. */
  shortSide: number;
};

/** An iPad's screen is at least 744 CSS pixels wide (iPad mini), an iPhone's at most 440. */
const PHONE_SHORT_SIDE = 700;

/**
 * An iPhone, also one that asks for desktop pages and calls itself a Mac: no Mac has a touch
 * screen. Its limits may well look sufficient, but the system ends a page at about 1.5 GB
 * (WebKit, https://bugs.webkit.org/show_bug.cgi?id=268816, comment 10), and the weights alone are 2.1 GB.
 * An iPad allows more, by device, and does not say how much: there the limits alone decide.
 */
function isPhoneWebKit({ userAgent, maxTouchPoints, shortSide }: Device): boolean {
  if (/iPhone|iPod/.test(userAgent)) return true;
  return /Macintosh/.test(userAgent) && maxTouchPoints > 1 && shortSide < PHONE_SHORT_SIDE;
}

/** Whether the model fits; an adapter that names no limits is not held against the device. */
export function modelFits(limits: GpuLimits | undefined, device: Device): boolean {
  if (isPhoneWebKit(device)) return false;
  return (
    (limits?.maxBufferSize ?? MIN_BUFFER_BYTES) >= MIN_BUFFER_BYTES &&
    (limits?.maxStorageBufferBindingSize ?? MIN_BINDING_BYTES) >= MIN_BINDING_BYTES
  );
}

/** Whether web-llm starts on this adapter at all; an unnamed limit is not held against it. */
export function engineStarts(limits: GpuLimits | undefined): boolean {
  return (limits?.maxStorageBuffersPerShaderStage ?? MIN_STORAGE_BUFFERS) >= MIN_STORAGE_BUFFERS;
}

export type PlatformVerdict =
  | "ok"
  | "no-webgpu"
  | "too-little-memory"
  | "gpu-too-limited"
  | "unknown";

/** What the GPU's state means for the browser engine. `unknown` holds nothing back. */
export function platformVerdict(gpu: GpuState): PlatformVerdict {
  if (gpu === "ready") return "ok";
  if (gpu === "silent") return "unknown";
  if (gpu === "unsupported") return "gpu-too-limited";
  return gpu === "small" ? "too-little-memory" : "no-webgpu";
}

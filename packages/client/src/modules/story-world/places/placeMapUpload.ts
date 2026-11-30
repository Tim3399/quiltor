/**
 * Getting a picture off disk and into the world, at a size worth keeping.
 *
 * A generated map arrives at whatever the generator felt like producing, often
 * far past what any screen shows. Shrinking it here is not thrift for its own
 * sake: the upload has to clear a request ceiling, and the picture then lives
 * inside the world database that every backup copies whole.
 */

import {
  orientationTransform,
  readExifOrientation,
  withUprightOrientation,
} from "./imageOrientation";

/** Beyond this the extra pixels are invisible on any canvas the app draws. */
const MAX_STORED_EDGE = 4096;

/** Matches the server's decoded-image ceiling, before base64 adds its third. */
export const MAX_MAP_IMAGE_BYTES = 10 * 1024 * 1024;

/** WebP at this quality is indistinguishable from the source for a map. */
const RECODE_QUALITY = 0.9;

const ACCEPTED_MAP_TYPES = "image/png,image/jpeg,image/webp";

export type PreparedMapImageIssue = "too_large" | "unsupported_format";

/**
 * Why prepared bytes cannot be sent, or null when the server can inspect them.
 *
 * Blob.type and the file name are hints supplied by the picker. The server
 * decides from bytes, so the client checks the same stable signatures after
 * optional recoding. Deeper header and dimension validation remains the
 * server's responsibility.
 */
export async function preparedMapImageIssue(content: Blob): Promise<PreparedMapImageIssue | null> {
  if (content.size > MAX_MAP_IMAGE_BYTES) return "too_large";
  const header = new Uint8Array(await content.slice(0, 12).arrayBuffer());
  if (
    header.length >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47 &&
    header[4] === 0x0d &&
    header[5] === 0x0a &&
    header[6] === 0x1a &&
    header[7] === 0x0a
  ) {
    return null;
  }
  if (header.length >= 2 && header[0] === 0xff && header[1] === 0xd8) return null;
  if (header.length >= 12 && ascii(header, 0, "RIFF") && ascii(header, 8, "WEBP")) {
    return null;
  }
  return "unsupported_format";
}

function ascii(bytes: Uint8Array, offset: number, expected: string): boolean {
  return [...expected].every(
    (character, index) => bytes[offset + index] === character.charCodeAt(0),
  );
}

export async function prepareMapImage(file: Blob): Promise<Blob> {
  // Environments without these -- a test renderer, an old browser -- keep the
  // original rather than failing: the server decides what it will accept.
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas !== "function") {
    return file;
  }
  // A picture with an EXIF turn is turned here and stored without EXIF, so it
  // looks the same in every browser (T-414). Its decoded copy says upright,
  // so a browser that applies the tag anyway cannot turn it a second time.
  let source: Blob = file;
  let orientation = 1;
  let turnedPng = false;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const found = readExifOrientation(bytes);
    if (found && found.value !== 1) {
      orientation = found.value;
      turnedPng = found.pngCrc !== undefined;
      source = new Blob([withUprightOrientation(bytes, found)], { type: file.type });
    }
  } catch {
    return file;
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(source, { imageOrientation: "none" });
  } catch {
    return file;
  }
  try {
    const longest = Math.max(bitmap.width, bitmap.height);
    if (longest <= MAX_STORED_EDGE && orientation === 1) return file;
    const ratio = Math.min(1, MAX_STORED_EDGE / longest);
    const width = Math.max(1, Math.round(bitmap.width * ratio));
    const height = Math.max(1, Math.round(bitmap.height * ratio));
    const upright = orientationTransform(orientation, width, height);
    const canvas = new OffscreenCanvas(upright.width, upright.height);
    const context = canvas.getContext("2d");
    if (!context) return file;
    context.setTransform(...upright.matrix);
    context.drawImage(bitmap, 0, 0, width, height);
    if (turnedPng) {
      // Turning a PNG must not cost a drawn map its fine lines. Only one that
      // would no longer clear the upload ceiling is recoded like the rest.
      const lossless = await canvas.convertToBlob({ type: "image/png" });
      if (lossless.size <= MAX_MAP_IMAGE_BYTES) return lossless;
    }
    return await canvas.convertToBlob({ type: "image/webp", quality: RECODE_QUALITY });
  } catch {
    return file;
  } finally {
    bitmap.close?.();
  }
}

/**
 * Ask for one image file.
 *
 * The input is created for the click and thrown away, rather than sitting
 * hidden in the toolbar's markup: a control in JSX is design-system debt the
 * ratchet refuses, and a picker is a gesture rather than part of the interface.
 * It is the browser's own dialog, so no host capability is involved and the
 * desktop shell behaves exactly like the web.
 */
export function askForMapImage(): Promise<Blob | null> {
  return new Promise((resolve) => {
    const picker = document.createElement("input");
    picker.type = "file";
    picker.accept = ACCEPTED_MAP_TYPES;
    // Out of the way but in the document: a detached input can be clicked
    // without a browser opening anything, which looks exactly like a button
    // that does nothing. `display: none` is not safe here for the same reason,
    // so it is moved off-screen instead.
    picker.style.position = "fixed";
    picker.style.left = "-9999px";
    picker.style.opacity = "0";
    document.body.append(picker);

    const settle = (file: Blob | null) => {
      picker.remove();
      resolve(file);
    };
    picker.addEventListener("change", () => settle(picker.files?.[0] ?? null), { once: true });
    // A dialog dismissed without choosing fires `cancel` where it is supported;
    // where it is not, the element is collected with the page rather than
    // leaving the promise pending forever on a path nothing awaits.
    picker.addEventListener("cancel", () => settle(null), { once: true });
    picker.click();
  });
}

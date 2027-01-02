/**
 * The EXIF orientation of a map image, read from its bytes.
 *
 * Browsers disagree about it: Chromium turns a JPEG or PNG by its EXIF block
 * but not a WebP, so the same phone photo lands upright or on its side
 * depending on the format (T-414). The upload therefore turns the picture
 * itself and stores it without EXIF. For that it needs the tag and where it
 * sits, so the copy that is decoded can have it neutralised first: a browser
 * that still applied it would otherwise turn the picture a second time.
 *
 * Mirrors `src/quiltor/domain/story_world/place_map_image.py`, which keeps its
 * own reading as a safeguard for images that arrive another way.
 */

export type ExifOrientation = {
  /** 1 to 8 as the EXIF tag defines it; 1 is upright. */
  value: number;
  /** Byte offset of the tag's inline SHORT value in the file. */
  offset: number;
  littleEndian: boolean;
  /** For PNG: the eXIf chunk's type+body range and CRC position, rewritten with the value. */
  pngCrc?: { start: number; end: number; at: number };
};

const ORIENTATION_TAG = 0x0112;

export function readExifOrientation(bytes: Uint8Array): ExifOrientation | null {
  try {
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return readJpeg(bytes);
    if (bytes[0] === 0x89 && ascii(bytes, 1, "PNG")) return readPng(bytes);
    if (ascii(bytes, 0, "RIFF") && ascii(bytes, 8, "WEBP")) return readWebp(bytes);
  } catch {
    // Damaged metadata is no rotation, exactly as on the server.
  }
  return null;
}

/** A copy whose orientation tag says upright, so no browser turns it on decode. */
export function withUprightOrientation(bytes: Uint8Array, orientation: ExifOrientation) {
  const copy = bytes.slice();
  const view = new DataView(copy.buffer);
  view.setUint16(orientation.offset, 1, orientation.littleEndian);
  if (orientation.pngCrc) {
    const { start, end, at } = orientation.pngCrc;
    view.setUint32(at, crc32(copy.subarray(start, end)), false);
  }
  return copy;
}

function readJpeg(bytes: Uint8Array): ExifOrientation | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let position = 2;
  while (position + 4 <= bytes.length) {
    if (bytes[position] !== 0xff) return null;
    const marker = bytes[position + 1];
    if (marker === 0xff) {
      position += 1;
      continue;
    }
    // Start of scan: no metadata follows that a browser would read.
    if (marker === 0xda || marker === 0xd9) return null;
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      position += 2;
      continue;
    }
    const length = view.getUint16(position + 2);
    const body = position + 4;
    if (marker === 0xe1 && ascii(bytes, body, "Exif\0\0")) {
      const found = readTiff(bytes, body + 6, body + length - 2);
      if (found) return found;
    }
    position = body + length - 2;
  }
  return null;
}

function readPng(bytes: Uint8Array): ExifOrientation | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let position = 8;
  while (position + 8 <= bytes.length) {
    const length = view.getUint32(position);
    const body = position + 8;
    if (ascii(bytes, position + 4, "eXIf")) {
      const found = readTiff(bytes, body, body + length);
      if (!found) return null;
      return { ...found, pngCrc: { start: position + 4, end: body + length, at: body + length } };
    }
    if (ascii(bytes, position + 4, "IEND")) return null;
    position = body + length + 4;
  }
  return null;
}

function readWebp(bytes: Uint8Array): ExifOrientation | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let position = 12;
  while (position + 8 <= bytes.length) {
    const length = view.getUint32(position + 4, true);
    const body = position + 8;
    if (ascii(bytes, position, "EXIF")) {
      // Some writers keep the JPEG style prefix the format forbids.
      const start = ascii(bytes, body, "Exif\0\0") ? body + 6 : body;
      return readTiff(bytes, start, body + length);
    }
    position = body + length + (length & 1);
  }
  return null;
}

function readTiff(bytes: Uint8Array, start: number, end: number): ExifOrientation | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let littleEndian: boolean;
  if (ascii(bytes, start, "II")) littleEndian = true;
  else if (ascii(bytes, start, "MM")) littleEndian = false;
  else return null;
  if (start + 8 > end || view.getUint16(start + 2, littleEndian) !== 0x2a) return null;
  const directory = start + view.getUint32(start + 4, littleEndian);
  if (directory + 2 > end) return null;
  const entries = view.getUint16(directory, littleEndian);
  for (let index = 0; index < entries; index += 1) {
    const entry = directory + 2 + index * 12;
    if (entry + 12 > end) return null;
    if (view.getUint16(entry, littleEndian) !== ORIENTATION_TAG) continue;
    const offset = entry + 8;
    const value = view.getUint16(offset, littleEndian);
    return value >= 1 && value <= 8 ? { value, offset, littleEndian } : null;
  }
  return null;
}

export function ascii(bytes: Uint8Array, offset: number, expected: string): boolean {
  return [...expected].every(
    (character, index) => bytes[offset + index] === character.charCodeAt(0),
  );
}

let crcTable: Uint32Array | undefined;

function crc32(data: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of data) crc = (crcTable[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * The canvas size and the transform that draw a stored picture upright.
 *
 * `width` and `height` are the drawn (already scaled) size of the stored
 * pixels; quarter turns (5 to 8) swap them for the canvas.
 */
type Matrix = [number, number, number, number, number, number];

export function orientationTransform(value: number, width: number, height: number) {
  const quarter = value >= 5 && value <= 8;
  const canvas = quarter ? { width: height, height: width } : { width, height };
  const upright: Matrix = [1, 0, 0, 1, 0, 0];
  const matrices: Record<number, Matrix> = {
    1: upright,
    2: [-1, 0, 0, 1, width, 0],
    3: [-1, 0, 0, -1, width, height],
    4: [1, 0, 0, -1, 0, height],
    5: [0, 1, 1, 0, 0, 0],
    6: [0, 1, -1, 0, height, 0],
    7: [0, -1, -1, 0, height, width],
    8: [0, -1, 1, 0, 0, width],
  };
  return { ...canvas, matrix: matrices[value] ?? upright };
}

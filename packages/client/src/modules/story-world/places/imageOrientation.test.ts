import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readExifOrientation, withUprightOrientation } from "./imageOrientation";

const fixture = (name: string) =>
  new Uint8Array(readFileSync(join(process.cwd(), "tests/fixtures/real-files", name)));

describe("readExifOrientation", () => {
  it.each([
    ["photo-exif6.jpg", 6],
    ["photo-exif8.jpg", 8],
    ["map-exif6.png", 6],
    ["map-exif6.webp", 6],
  ])("reads the orientation of %s", (name, value) => {
    expect(readExifOrientation(fixture(name))?.value).toBe(value);
  });

  it.each(["photo-exif6.jpg", "map-exif6.png", "map-exif6.webp"])(
    "rewrites %s to upright so a second read sees no turn",
    (name) => {
      const bytes = fixture(name);
      const upright = withUprightOrientation(bytes, readExifOrientation(bytes)!);
      expect(readExifOrientation(upright)?.value).toBe(1);
      expect(upright.length).toBe(bytes.length);
    },
  );

  it("treats bytes without EXIF as no rotation", () => {
    expect(readExifOrientation(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]))).toBeNull();
    expect(readExifOrientation(new Uint8Array(4))).toBeNull();
  });
});

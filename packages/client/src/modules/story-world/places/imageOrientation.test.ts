import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  orientationTransform,
  readExifOrientation,
  withUprightOrientation,
} from "./imageOrientation";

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

describe("orientationTransform", () => {
  // Where the EXIF standard puts the first stored row and the first stored column of a picture
  // when it is seen upright (F-414-4).
  it.each([
    [1, "top", "left"],
    [2, "top", "right"],
    [3, "bottom", "right"],
    [4, "bottom", "left"],
    [5, "left", "top"],
    [6, "right", "top"],
    [7, "right", "bottom"],
    [8, "left", "bottom"],
  ])("draws orientation %i with its first row %s and its first column %s", (value, row, column) => {
    const [width, height] = [30, 20];
    const canvas = orientationTransform(value, width, height);
    const [a, b, c, d, e, f] = canvas.matrix;
    // As a canvas applies its matrix to a point of the stored picture.
    const drawn = (x: number, y: number) => [a * x + c * y + e, b * x + d * y + f];
    const liesOn = (side: string, [x, y]: number[]) =>
      ({ top: y === 0, bottom: y === canvas.height, left: x === 0, right: x === canvas.width })[
        side
      ];
    expect(liesOn(row, drawn(0, 0)) && liesOn(row, drawn(width, 0))).toBe(true);
    expect(liesOn(column, drawn(0, 0)) && liesOn(column, drawn(0, height))).toBe(true);
    // The whole picture fills the canvas.
    const quarter = value >= 5;
    expect([canvas.width, canvas.height]).toEqual(quarter ? [height, width] : [width, height]);
    const far = drawn(width, height);
    expect(liesOn(row, far) || liesOn(column, far)).toBe(false);
    expect(far.every((at, axis) => at >= 0 && at <= [canvas.width, canvas.height][axis])).toBe(
      true,
    );
  });
});

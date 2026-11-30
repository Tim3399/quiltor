import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";

// T-414: a phone photo must reach the world upright in every browser, whatever its format.
// Chromium turns a JPEG or PNG by its EXIF block but not a WebP, so prepareMapImage turns the
// picture itself and stores it without EXIF. This runs the real module in a real browser: jsdom
// has no image decoder and no canvas.
//
// The fixtures are a drawing stored 400 x 300 with sea along the top edge and sand along the
// bottom. Upright (orientation 6, a quarter turn clockwise) the sea is on the right; for 8 it is
// on the left. A picture turned twice would be 400 x 300 again.

const moduleUrl = `/@fs/${resolve("packages/client/src/modules/story-world/places/placeMapUpload.ts").replaceAll("\\", "/")}`;
const fixture = (name: string) =>
  [...readFileSync(join("tests/fixtures/real-files", name))] as number[];

const cases = [
  { name: "photo-exif6.jpg", type: "image/jpeg", sea: "right" },
  { name: "photo-exif8.jpg", type: "image/jpeg", sea: "left" },
  { name: "map-exif6.png", type: "image/png", sea: "right" },
  { name: "map-exif6.webp", type: "image/webp", sea: "right" },
] as const;

test.describe("map image orientation", () => {
  test.skip(
    ({ isMobile }) => isMobile,
    "the decoder does not depend on the viewport; desktop covers it",
  );

  test.beforeEach(async ({ page }) => {
    await page.goto("/");
  });

  for (const sample of cases) {
    test(`stores ${sample.name} upright, without turning it twice`, async ({ page }) => {
      const result = await page.evaluate(
        async ({ url, bytes, type }) => {
          const { prepareMapImage } = (await import(url)) as {
            prepareMapImage: (file: Blob) => Promise<Blob>;
          };
          const measure = async (blob: Blob) => {
            const bitmap = await createImageBitmap(blob);
            const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
            const context = canvas.getContext("2d")!;
            context.drawImage(bitmap, 0, 0);
            // The mean of a whole column: a single pixel can land on one of the grid lines.
            const pixel = (x: number) => {
              const data = context.getImageData(x, 0, 1, bitmap.height).data;
              const mean = (channel: number) => {
                let sum = 0;
                for (let i = channel; i < data.length; i += 4) sum += data[i] ?? 0;
                return sum / bitmap.height;
              };
              return [mean(0), mean(1), mean(2)];
            };
            return {
              width: bitmap.width,
              height: bitmap.height,
              left: pixel(5),
              right: pixel(bitmap.width - 6),
            };
          };
          const once = await prepareMapImage(new Blob([new Uint8Array(bytes)], { type }));
          // The stored result has no EXIF left, so a second upload must leave it as it is.
          const twice = await prepareMapImage(once);
          return {
            once: await measure(once),
            twice: await measure(twice),
            same: once === twice,
            type: once.type,
          };
        },
        { url: moduleUrl, bytes: fixture(sample.name), type: sample.type },
      );

      const isSea = ([red, , blue]: number[]) => blue! > red!;
      for (const shown of [result.once, result.twice]) {
        expect(shown.width).toBe(300);
        expect(shown.height).toBe(400);
        expect(isSea(sample.sea === "right" ? shown.right : shown.left)).toBe(true);
        expect(isSea(sample.sea === "right" ? shown.left : shown.right)).toBe(false);
      }
      expect(result.same).toBe(true);
      // A PNG stays lossless; the lossy sources are recoded as WebP.
      expect(result.type).toBe(sample.type === "image/png" ? "image/png" : "image/webp");
    });
  }

  test("recodes a turned PNG as WebP once lossless would exceed the upload ceiling", async ({
    page,
  }) => {
    const result = await page.evaluate(
      async ({ url, bytes }) => {
        const { prepareMapImage, MAX_MAP_IMAGE_BYTES } = (await import(url)) as {
          prepareMapImage: (file: Blob) => Promise<Blob>;
          MAX_MAP_IMAGE_BYTES: number;
        };
        // Noise does not compress: 2048 x 2048 random pixels stay above the ceiling as PNG.
        const canvas = new OffscreenCanvas(2048, 2048);
        const context = canvas.getContext("2d");
        if (!context) throw new Error("no 2d context");
        const noise = context.createImageData(2048, 2048);
        for (let offset = 0; offset < noise.data.length; offset += 65_536) {
          crypto.getRandomValues(noise.data.subarray(offset, offset + 65_536));
        }
        for (let alpha = 3; alpha < noise.data.length; alpha += 4) noise.data[alpha] = 255;
        context.putImageData(noise, 0, 0);
        const plain = new Uint8Array(
          await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer(),
        );
        // Carry the fixture's eXIf chunk over, right behind the 33 byte signature and IHDR.
        const donor = new Uint8Array(bytes);
        const view = new DataView(donor.buffer);
        let position = 8;
        while (String.fromCharCode(...donor.subarray(position + 4, position + 8)) !== "eXIf") {
          position += view.getUint32(position) + 12;
        }
        const exif = donor.subarray(position, position + view.getUint32(position) + 12);
        const turned = new Blob([plain.subarray(0, 33), exif, plain.subarray(33)], {
          type: "image/png",
        });
        const stored = await prepareMapImage(turned);
        return { source: turned.size, type: stored.type, size: stored.size, MAX_MAP_IMAGE_BYTES };
      },
      { url: moduleUrl, bytes: fixture("map-exif6.png") },
    );
    expect(result.source).toBeGreaterThan(result.MAX_MAP_IMAGE_BYTES);
    expect(result.type).toBe("image/webp");
    expect(result.size).toBeLessThanOrEqual(result.MAX_MAP_IMAGE_BYTES);
  });
});

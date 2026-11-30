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
          return { once: await measure(once), twice: await measure(twice), same: once === twice };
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
    });
  }
});

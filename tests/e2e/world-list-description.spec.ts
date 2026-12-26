import { expect, test } from "./support/transient-network";

/**
 * T-444: a world's line "Zuletzt geändert 10.12.2026" ended in an ellipsis in the world list at
 * 360px ("Zuletzt geändert 1.12..."): the list keeps 10px on its right for its scrollbar, and with
 * a two-digit day and month the date no longer fit. The line now breaks instead of being cut.
 */
const SCREENS = [
  { width: 320, height: 640 },
  { width: 360, height: 740 },
];

const LANGUAGES = [
  { lang: "de", date: "10.12.2026" },
  { lang: "en", date: "12/10/2026" },
] as const;

for (const screen of SCREENS) {
  for (const touch of [false, true]) {
    for (const { lang, date } of LANGUAGES) {
      test.describe(`${screen.width}px, ${touch ? "touch" : "mouse"}, ${lang}`, () => {
        test.use({ viewport: screen, hasTouch: touch, isMobile: touch });

        test("the date of every world is whole, and the card stays inside the list", async ({
          page,
        }, testInfo) => {
          await page.emulateMedia({ reducedMotion: "reduce" });
          await page.addInitScript((selected) => {
            localStorage.setItem("quiltor-interface-language", selected);
          }, lang);
          await page.route("**/api/whoami", (route) => route.fulfill({ json: { ok: false } }));
          await page.route("**/api/worlds", (route) =>
            route.fulfill({
              json: {
                ok: true,
                worlds: [
                  {
                    id: "one",
                    title: "Ein ziemlich langer Weltname für den Test",
                    backupUrl: "",
                    updated: "2026-12-10T12:00:00Z",
                  },
                  { id: "two", title: "Der Hafen", backupUrl: "", updated: "2026-12-10T12:00:00Z" },
                  {
                    id: "three",
                    title: "Die dritte Welt",
                    backupUrl: "",
                    updated: "2026-11-21T12:00:00Z",
                  },
                ],
              },
            }),
          );
          await page.goto("/");
          await expect(page.locator(".selection-card__description").first()).toBeVisible();
          await page.evaluate(() => document.fonts.ready);

          const lines = await page.locator(".selection-card__description").evaluateAll((nodes) =>
            nodes.map((node) => {
              const text = node as HTMLElement;
              const own = text.getBoundingClientRect();
              const action = text.closest(".selection-card__action")?.getBoundingClientRect();
              const range = document.createRange();
              range.selectNodeContents(text);
              const rects = Array.from(range.getClientRects());
              const right = Math.max(...rects.map((r) => r.right));
              return {
                text: text.textContent ?? "",
                // Cut off: the box scrolls (overflow hidden, one line) or the text leaves it.
                clipped: text.scrollWidth > text.clientWidth + 1,
                outside: right > own.right + 1 || (action ? right > action.right : false),
                lines: new Set(rects.map((r) => Math.round(r.top))).size,
              };
            }),
          );
          expect(lines.length).toBe(3);
          for (const line of lines) {
            expect(line.clipped, `cut off: ${JSON.stringify(lines)}`).toBe(false);
            expect(line.outside, `leaves its box: ${JSON.stringify(lines)}`).toBe(false);
          }
          expect(
            lines.some((line) => line.text.includes(date)),
            `the full date ${date} is in the text: ${JSON.stringify(lines)}`,
          ).toBe(true);
          const sideways = await page.evaluate(
            () => document.documentElement.scrollWidth - window.innerWidth,
          );
          expect(sideways, "the page does not scroll sideways").toBeLessThanOrEqual(0);

          await page.locator(".selection-card").first().scrollIntoViewIfNeeded();
          await page.screenshot({
            path: testInfo.outputPath(
              `weltliste-${screen.width}-${touch ? "touch" : "maus"}-${lang}.png`,
            ),
          });
        });
      });
    }
  }
}

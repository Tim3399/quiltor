import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import de from "../../locales/de";
import en from "../../locales/en";

const clientSources = join(process.cwd(), "packages", "client", "src");

/** The action each productive hold dialog names, read from its source: a new place is measured too. */
function heldActions() {
  const files = readdirSync(clientSources, { recursive: true, encoding: "utf8" }).filter(
    (file) => file.endsWith(".tsx") && !/\.(?:test|story)\.tsx$/.test(file),
  );
  let dialogs = 0;
  const actions: string[] = [];
  for (const file of files) {
    const source = readFileSync(join(clientSources, file), "utf8");
    dialogs += source.match(/confirmation="hold"/g)?.length ?? 0;
    for (const match of source.matchAll(/t\("holdToConfirm", \{ label: t\("(\w+)"\) \}\)/g)) {
      if (match[1]) actions.push(match[1]);
    }
  }
  return { dialogs, actions };
}

// D-CI-48133783358 b, D-610: the hold button changes its label when the hold starts. The
// shorter label once moved the button to the other footer row, away from a resting mouse, and
// the pointerleave ended the hold. Its width at rest and while held must be the same.
test("the hold button keeps its width while it is held", async ({ page }) => {
  await page.goto("/?story=ConfirmDialog%2FHoldToConfirm&theme=light");
  const hold = page.getByRole("button", {
    name: "Welt löschen – gedrückt halten zum Bestätigen",
    exact: true,
  });
  await expect(hold).toBeVisible();
  const atRest = await hold.evaluate((element) => element.getBoundingClientRect().width);

  await hold.focus();
  await page.keyboard.down("Space");
  await expect(hold).toHaveAttribute("data-holding", "true");
  await expect(hold).toHaveText("Weiter halten …", { useInnerText: true });
  const held = await hold.evaluate((element) => element.getBoundingClientRect().width);
  await page.keyboard.up("Space");
  await expect(hold).not.toHaveAttribute("data-holding", "true");

  expect(held).toBe(atRest);
});

// D-630: the button confirms something final, so neither label may ever be cut off. The story has
// one text of its own; this measures the texts of every place that uses the hold dialog.
async function expectEveryTextReadable(page: Page) {
  // Every place and both languages in one test: on a loaded machine that takes longer than one story.
  test.setTimeout(180_000);
  const { dialogs, actions } = heldActions();
  expect(dialogs, "hold dialogs in the product").toBeGreaterThan(0);
  expect(actions, "every hold dialog names its action through holdToConfirm").toHaveLength(dialogs);

  for (const [language, catalog] of Object.entries({ de, en })) {
    const texts = catalog as Record<string, string>;
    for (const action of new Set(actions)) {
      await test.step(`${language}: ${action}`, async () => {
        const label = texts[action];
        if (!label) throw new Error(`${language} has no text for ${action}`);
        const labels = [
          texts.holdToConfirm?.replace("{label}", label) ?? "",
          texts.keepHolding ?? "",
        ];
        await page.goto("/?story=ConfirmDialog%2FHoldToConfirm&theme=light");
        const hold = page.locator(".ui-confirm-dialog__hold");
        await expect(hold).toBeVisible();
        await page.locator(".ui-confirm-dialog__hold-labels > span").evaluateAll((spans, next) => {
          for (const [index, span] of spans.entries()) {
            if (span.firstChild) span.firstChild.nodeValue = next[index] ?? "";
          }
        }, labels);
        await page.evaluate(() => document.fonts.ready);
        const expectReadable = async (text: string) => {
          await expect(hold).toHaveText(text, { useInnerText: true });
          const cut = await hold.evaluate((button) =>
            [...button.querySelectorAll<HTMLElement>("span")]
              .filter((span) => getComputedStyle(span).visibility === "visible")
              .filter(
                (span) =>
                  span.scrollWidth > span.clientWidth || span.scrollHeight > span.clientHeight,
              )
              .map(
                (span) =>
                  `${span.textContent}: ${span.scrollWidth} x ${span.scrollHeight} in ` +
                  `${span.clientWidth} x ${span.clientHeight}`,
              ),
          );
          expect(cut, `"${text}" is cut off`).toEqual([]);
          // A label that does not wrap widens the button, its dialog and the page instead.
          const outside = await hold.evaluate((button) => {
            const box = button.getBoundingClientRect();
            const dialog = button.closest('[role="alertdialog"]');
            const page = document.documentElement.clientWidth;
            return [
              ...(box.left < 0 || box.right > page ? ["button leaves the page"] : []),
              ...(button.scrollWidth > button.clientWidth ? ["button overflows"] : []),
              ...(dialog && dialog.scrollWidth > dialog.clientWidth ? ["dialog overflows"] : []),
              ...(document.documentElement.scrollWidth > page ? ["page scrolls sideways"] : []),
            ];
          });
          expect(outside, `"${text}" does not fit`).toEqual([]);
        };

        const size = () =>
          hold.evaluate((button) => {
            const { width, height } = button.getBoundingClientRect();
            return { width, height };
          });

        await expectReadable(labels[0] ?? "");
        const lines = await hold.evaluate((button) => {
          const node = button.querySelector(".ui-confirm-dialog__hold-labels > span")?.firstChild;
          const byTop = new Map<number, string>();
          for (const [index, character] of [...(node?.textContent ?? "")].entries()) {
            const range = document.createRange();
            range.setStart(node as Node, index);
            range.setEnd(node as Node, index + 1);
            const top = Math.round(range.getBoundingClientRect().top);
            byTop.set(top, (byTop.get(top) ?? "") + character);
          }
          // The space at the break is on no line.
          return [...byTop.values()]
            .map((line) => line.replaceAll("\u00a0", " ").trim())
            .filter(Boolean);
        });
        // On two lines, the action and what to do stay together (T-524).
        const hint = (texts.holdToConfirm ?? "").split("· ")[1] ?? "";
        expect([[`${label} · ${hint}`], [`${label} ·`, hint]]).toContainEqual(lines);
        const atRest = await size();
        await hold.focus();
        await page.keyboard.down("Space");
        await expect(hold).toHaveAttribute("data-holding", "true");
        await expectReadable(labels[1] ?? "");
        expect(await size()).toEqual(atRest);
        await page.keyboard.up("Space");
      });
    }
  }
}

test("both hold labels are completely readable with every product text", async ({ page }) => {
  await expectEveryTextReadable(page);
});

// T-524: the narrowest window, also a desktop at 400 % zoom. Here the longest text needs two lines.
test("both hold labels are completely readable at 320 px", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await expectEveryTextReadable(page);
});

// T-524: the approved two-line label has block padding above and below it, at rest and held.
test("the hold button keeps its block padding on two lines at 320 px", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/?story=ConfirmDialog%2FHoldToConfirm&theme=light");
  const hold = page.locator(".ui-confirm-dialog__hold");
  await expect(hold).toBeVisible();
  await page
    .locator(".ui-confirm-dialog__hold-labels > span")
    .first()
    .evaluate(
      (span, text) => {
        if (span.firstChild) span.firstChild.nodeValue = text;
      },
      de.holdToConfirm.replace("{label}", de.restoreBackup),
    );
  const padding = () =>
    hold.evaluate((button) => {
      const style = getComputedStyle(button);
      const lines = button
        .querySelector(".ui-confirm-dialog__hold-labels")
        ?.getBoundingClientRect();
      return { top: style.paddingTop, bottom: style.paddingBottom, label: lines?.height ?? 0 };
    });
  const atRest = await padding();
  expect(atRest.label, "the label is on two lines").toBeGreaterThan(24);
  expect(parseFloat(atRest.top), "padding above the label").toBeGreaterThan(0);
  expect(atRest.bottom).toBe(atRest.top);
  await hold.focus();
  await page.keyboard.down("Space");
  await expect(hold).toHaveAttribute("data-holding", "true");
  expect(await padding()).toEqual(atRest);
  await page.keyboard.up("Space");
});

// T-512: the button captures the pointer, so only the distance can tell that it was pulled away.
test("pulling the pointer off the hold button ends the hold, a tremble does not", async ({
  page,
}) => {
  await page.goto("/?story=ConfirmDialog%2FHoldToConfirm&theme=light");
  const hold = page.locator(".ui-confirm-dialog__hold");
  await expect(hold).toBeVisible();
  const box = await hold.boundingBox();
  if (!box) throw new Error("the hold button has no box");

  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect(hold).toHaveAttribute("data-holding", "true");
  await page.mouse.move(box.x + box.width / 2, box.y - 6);
  await expect(hold).toHaveAttribute("data-holding", "true");
  await page.mouse.move(box.x + box.width / 2, box.y - 40);
  await expect(hold).not.toHaveAttribute("data-holding", "true");
  await page.mouse.up();
});

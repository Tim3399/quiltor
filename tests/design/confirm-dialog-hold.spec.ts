import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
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
test("both hold labels are completely readable with every product text", async ({ page }) => {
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
              .filter((span) => span.scrollWidth > span.clientWidth)
              .map((span) => `${span.textContent}: ${span.scrollWidth} > ${span.clientWidth}`),
          );
          expect(cut, `"${text}" is cut off`).toEqual([]);
        };

        await expectReadable(labels[0] ?? "");
        await hold.focus();
        await page.keyboard.down("Space");
        await expect(hold).toHaveAttribute("data-holding", "true");
        await expectReadable(labels[1] ?? "");
        await page.keyboard.up("Space");
      });
    }
  }
});

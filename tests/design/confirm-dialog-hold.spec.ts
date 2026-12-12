import { expect, test } from "@playwright/test";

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

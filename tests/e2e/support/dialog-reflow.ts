import { expect, type Locator } from "@playwright/test";

/** Doubles every text of a dialog; none of the parts named may then be wider than its box. */
export async function expectReflowAtDoubledText(dialog: Locator, parts: string) {
  await dialog.evaluate((root) => {
    const elements = [root as HTMLElement, ...root.querySelectorAll<HTMLElement>("*")];
    const sizes = elements.map((element) => Number.parseFloat(getComputedStyle(element).fontSize));
    elements.forEach((element, index) => {
      element.style.transition = "none";
      element.style.fontSize = `${sizes[index] * 2}px`;
    });
  });
  const overflow = await dialog.evaluate(
    (root, selector) =>
      [root, ...root.querySelectorAll(selector)]
        .map((element) => ({
          className: element.className,
          scroll: element.scrollWidth,
          client: element.clientWidth,
        }))
        .filter((element) => element.scroll > element.client + 1),
    parts,
  );
  expect(overflow).toEqual([]);
}

/** Fifteen times Tab: the focus goes round in the dialog. */
export async function expectTabStaysIn(dialog: Locator) {
  for (let index = 0; index < 15; index += 1) {
    await dialog.page().keyboard.press("Tab");
    expect(await dialog.evaluate((root) => root.contains(document.activeElement))).toBe(true);
  }
}

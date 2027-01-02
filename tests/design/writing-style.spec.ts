import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

const themes = ["light", "dark"] as const;

async function openScene(page: Page, theme: (typeof themes)[number]) {
  await page.goto(`/?scene=writing-style&theme=${theme}`);
  await expect(page.locator('[data-scene-part="findings"]')).toBeVisible();
}

for (const theme of themes) {
  test(`the style tab is readable and stays within the control column, ${theme}`, async ({
    page,
  }) => {
    await openScene(page, theme);
    const panel = page.locator('[data-scene-part="findings"]');
    await panel.getByText("Regeln", { exact: true }).click();
    await panel.getByText("Wortlisten", { exact: true }).click();
    await panel.getByRole("button", { name: "Eben", exact: true }).click();
    await expect(panel.getByText("Dieses Füllwort lässt sich oft streichen.")).toBeVisible();

    await page.locator('[data-scene-part="grammar"]').getByText("Regeln", { exact: true }).click();

    for (const part of ["findings", "missing", "grammar"]) {
      const wide = await page
        .locator(`[data-scene-part="${part}"]`)
        .evaluate((element) => element.scrollWidth - element.clientWidth);
      expect(wide, `${part} is wider than the column`).toBeLessThanOrEqual(0);
    }
    const { violations } = await new AxeBuilder({ page })
      .include('[data-design-scene="writing-style"]')
      .analyze();
    expect(violations.map(({ id, nodes }) => `${id}: ${nodes[0]?.html}`)).toEqual([]);
  });

  test(`a mark of the style run does not look like one of the grammar check, ${theme}`, async ({
    page,
  }) => {
    await openScene(page, theme);
    const look = (selector: string) =>
      page.locator(selector).evaluate((mark) => {
        const { textDecorationStyle, textDecorationColor } = getComputedStyle(mark);
        return { textDecorationStyle, textDecorationColor };
      });
    const style = await look("p:first-child > .writing-issue.is-style");
    const grammar = await look(".writing-issue:not(.is-style)");
    // By shape as well as by colour: not everyone tells the two colours apart.
    expect(style.textDecorationStyle).toBe("dotted");
    expect(grammar.textDecorationStyle).toBe("wavy");
    expect(style.textDecorationColor).not.toBe(grammar.textDecorationColor);
  });

  test(`a find inside another one stands out from it, ${theme}`, async ({ page }) => {
    await openScene(page, theme);
    const sentence = page.locator('[data-scene-part="nested"] > .writing-issue');
    const word = sentence.locator(".writing-issue").first();
    const ground = (mark: typeof word) =>
      mark.evaluate((element) => getComputedStyle(element).backgroundColor);
    // The line of the word falls on the line of the sentence; the ground is what tells them apart.
    expect(await ground(sentence)).toBe("rgba(0, 0, 0, 0)");
    expect(await ground(word)).not.toBe("rgba(0, 0, 0, 0)");
    await expect(word).toHaveCSS("text-decoration-line", "underline");
  });
}

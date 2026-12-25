import type { Page } from "@playwright/test";

/** The note field on the storyboard card of a referenced element. */
export function cardNote(page: Page, label: string) {
  return page
    .locator('[data-storyboard-node-kind="reference"]')
    .filter({ hasText: label })
    .getByRole("textbox", { name: `Notiz zu ${label}` });
}

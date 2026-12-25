import type { Page } from "@playwright/test";

/** Before the first page load: the interface in German and in `theme`. */
export async function presetGermanInterface(page: Page, theme = "light") {
  await page.addInitScript((selected) => {
    localStorage.setItem("quiltor-theme", selected);
    localStorage.setItem("quiltor-interface-language", "de");
  }, theme);
}

/** Leaves the open world for the list of worlds, through the "Mehr" menu. */
export async function returnToWorldSelection(page: Page) {
  await page.getByRole("button", { name: "Mehr", exact: true }).click();
  await page.getByRole("menuitem", { name: "Zur Weltauswahl", exact: true }).click();
}

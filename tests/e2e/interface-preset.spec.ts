import { presetGermanInterface } from "./support/interface";
import { expect, test } from "./support/transient-network";

// Each case asks for the theme the system does not prefer, so a preset that ignores its
// argument or sets no theme at all cannot pass by falling back (T-640).
for (const { theme, system } of [
  { theme: "dark", system: "light" },
  { theme: "light", system: "dark" },
] as const) {
  test(`The interface preset opens the app in ${theme} mode`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: system });
    await presetGermanInterface(page, theme);
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Welt öffnen" })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  });
}

// A dark system, so that a default of "system" or "dark" cannot pass.
test("The interface preset without a theme opens the app in light mode", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await presetGermanInterface(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Welt öffnen" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
});

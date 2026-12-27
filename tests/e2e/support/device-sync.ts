import type { Page, Route } from "@playwright/test";

/** Switches device sync on or off for a page: `deviceSync` of `/api/capabilities`. */
export async function syncAvailability(page: Page, available: boolean) {
  await page.route("**/api/capabilities", async (route: Route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({
      response,
      json: { ...body, instance: { ...body.instance, deviceSync: available } },
    });
  });
}

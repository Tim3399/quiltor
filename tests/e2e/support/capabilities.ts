import type { BrowserContext, Page } from "@playwright/test";

/** The server's own capabilities with these values of the instance and the user in their place. */
export async function overrideCapabilities(
  target: Page | BrowserContext,
  { instance, user }: { instance?: Record<string, unknown>; user?: Record<string, unknown> },
) {
  await target.route("**/api/capabilities", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({
      response,
      json: {
        ...body,
        instance: { ...body.instance, ...instance },
        user: { ...body.user, ...user },
      },
    });
  });
}

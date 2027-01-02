import type { Page } from "@playwright/test";
import { overrideCapabilities } from "./capabilities";

/** Switches device sync on or off for a page: `deviceSync` of `/api/capabilities`. */
export async function syncAvailability(page: Page, available: boolean) {
  await overrideCapabilities(page, { instance: { deviceSync: available } });
}

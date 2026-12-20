import { messageCatalog, readUiLocale } from "../../i18n";
import { ApplicationGatewayError, applicationErrorMessage } from "../../platform";

// The world picker has no draft to rescue: a locked world gets its own advice there, while the
// editor keeps errorStorageLocked (T-439-2).
export function worldPickerErrorMessage(error: unknown): string {
  if (error instanceof ApplicationGatewayError && error.code === "storage.locked") {
    return messageCatalog(readUiLocale()).worldPickerStorageLocked;
  }
  return applicationErrorMessage(error);
}

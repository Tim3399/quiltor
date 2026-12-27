import { messageCatalog, readUiLocale } from "../i18n";
import type { PlatformGateway, SaveFileResult } from "./PlatformGateway";

/** Codes an author can act on: the bridge's (hosts/desktop/bridge/api.py) and desktopFileGateway's. */
const SAVE_FAILURE_MESSAGES = {
  "file.dialog_failed": "fileSaveDialogFailed",
  "file.write_failed": "fileSaveWriteFailed",
  "native_bridge.not_connected": "fileSaveNotConnected",
  "native_bridge.not_ready": "fileSaveNotReady",
  "native_bridge.capability_unavailable": "fileSaveUnavailable",
} as const;

/** The one place a failed save becomes text; an unknown code keeps the caller's fallback. */
export function saveFailureMessage(
  result: Extract<SaveFileResult, { status: "failed" }>,
  fallback: string,
): string {
  if (result.error) return result.error;
  // Own rows only: a code such as "constructor" names something every object inherits.
  const key =
    result.code && Object.hasOwn(SAVE_FAILURE_MESSAGES, result.code)
      ? SAVE_FAILURE_MESSAGES[result.code as keyof typeof SAVE_FAILURE_MESSAGES]
      : undefined;
  return key ? messageCatalog(readUiLocale())[key] : fallback;
}

/** A failed save whose message is already meant for the author. */
export class FileSaveError extends Error {}

export async function saveBlob(
  platform: PlatformGateway,
  name: string,
  blob: Blob,
  fallbackError: string,
): Promise<void> {
  const result = await platform.files.save(name, blob);
  if (result.status === "saved" || result.status === "cancelled") return;
  throw new FileSaveError(saveFailureMessage(result, fallbackError));
}

export function saveTextFile(
  platform: PlatformGateway,
  name: string,
  content: string,
  fallbackError: string,
  type = "text/plain;charset=utf-8",
): Promise<void> {
  return saveBlob(platform, name, new Blob([content], { type }), fallbackError);
}

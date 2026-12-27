// The type only, no runtime import: otherwise every user of shared would drag the complete
// language catalogues along -- and with them their JSON manifests, which break Playwright's
// ESM loader. The React hook for it lives in app/shell, where the binding to i18n belongs.
import type { Translate } from "../i18n";

// The platform never changes while the app runs, so it is sniffed exactly once here and every
// shortcut label reads this one constant afterwards.
export const IS_APPLE_OS =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/i.test(`${navigator.platform || ""} ${navigator.userAgent || ""}`);

// Apple writes modifiers as symbols without separators, Windows and Linux spell them out and join
// them with a plus. The spelled-out word comes from the locales: a German keyboard says "Strg", not
// "Ctrl".
export function shortcut(key: string, t: Translate, modifiers: { shift?: boolean } = {}): string {
  if (IS_APPLE_OS) return `${modifiers.shift ? "⇧" : ""}⌘${key}`;
  const parts = [t("keyControl")];
  if (modifiers.shift) parts.push(t("keyShift"));
  parts.push(key);
  return parts.join("+");
}

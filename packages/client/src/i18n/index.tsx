import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { OverlayLabels } from "../design/components/Sheet/overlayLabels";
import { PRODUCT_NAME } from "../config/branding";
import { quiltorClient } from "../platform";
import {
  defaultUiLocale,
  isUiLocale,
  localeManifest,
  messageCatalog,
  type MessageKey,
  type UiLocale,
} from "./catalogs";

export type { MessageKey, UiLocale } from "./catalogs";
export { availableLocales, messageCatalog } from "./catalogs";

export const uiLocaleStorageKey = "quiltor-interface-language";
export type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

const I18nContext = createContext<{
  locale: UiLocale;
  setLocale: (locale: UiLocale) => void;
  t: Translate;
} | null>(null);

function translate(locale: UiLocale, key: MessageKey, params?: Record<string, string | number>) {
  const message = messageCatalog(locale)[key];
  if (!params) return message;
  // In one pass and with a function: nothing in a value is read as a placeholder or as `$&`.
  // `{n|Wort|Wörter}` is the noun for the number passed as `n`: the first for exactly one.
  return message.replace(
    /\{(\w+)(?:\|([^{}|]*)\|([^{}|]*))?\}/g,
    (placeholder, name: string, one?: string, many?: string) => {
      if (!Object.hasOwn(params, name)) return placeholder;
      const value = String(params[name]);
      if (one === undefined) return value;
      return value === "1" ? one : (many as string);
    },
  );
}

export function readUiLocale(): UiLocale {
  const preferences = quiltorClient.platform.preferences;
  const stored = preferences.get(uiLocaleStorageKey) ?? preferences.get("writer-language");
  return isUiLocale(stored) ? stored : defaultUiLocale;
}

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [locale, setLocale] = useState<UiLocale>(readUiLocale);
  useEffect(() => {
    const preferences = quiltorClient.platform.preferences;
    preferences.set(uiLocaleStorageKey, locale);
    preferences.remove("writer-language");
    const manifest = localeManifest(locale);
    document.documentElement.lang = locale;
    document.documentElement.dir = manifest.direction;
    document.title = `${PRODUCT_NAME} · ${messageCatalog(locale).authorWorkshop}`;
  }, [locale]);
  const value = useMemo(
    () => ({
      locale,
      setLocale,
      t: (key: MessageKey, params?: Record<string, string | number>) =>
        translate(locale, key, params),
    }),
    [locale],
  );
  const exitLabels = useMemo(
    () => ({ close: translate(locale, "close"), back: translate(locale, "back") }),
    [locale],
  );
  return (
    <I18nContext.Provider value={value}>
      <OverlayLabels.Provider value={exitLabels}>{children}</OverlayLabels.Provider>
    </I18nContext.Provider>
  );
}

export function useI18n() {
  const value = useContext(I18nContext);
  if (!value) throw new Error("useI18n must be used within I18nProvider");
  return value;
}

export function translateUiMessage(
  locale: UiLocale,
  key: MessageKey,
  params?: Record<string, string | number>,
) {
  return translate(locale, key, params);
}

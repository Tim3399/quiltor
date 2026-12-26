import type { UiLocale } from "../../i18n";

export const wordCount = (value = "") => (value.trim() ? value.trim().split(/\s+/).length : 0);

/** Standard pages of 250 words, with one decimal, the way the interface language writes it. */
export const standardPages = (words: number, locale: UiLocale) =>
  (words / 250).toLocaleString(locale, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
    useGrouping: false,
  });

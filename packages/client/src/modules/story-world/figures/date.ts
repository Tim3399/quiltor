import type { Translate, UiLocale } from "../../../i18n";

export function momentDateDiffDays(from?: string, to?: string): number | undefined {
  if (!from || !to) return undefined;
  const start = new Date(`${from}T00:00:00`),
    end = new Date(`${to}T00:00:00`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return undefined;
  return Math.round((end.getTime() - start.getTime()) / 86400000);
}

export function formatMomentDate(value: string, locale: UiLocale): string {
  const date = new Date(`${value}T00:00:00`);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleDateString(locale, { day: "2-digit", month: "2-digit", year: "numeric" });
}

export function formatDuration(days: number, t: Translate): string {
  if (days === 0) return t("durationSameDay");
  return days === 1 ? t("durationOneDay") : t("durationDays", { days });
}

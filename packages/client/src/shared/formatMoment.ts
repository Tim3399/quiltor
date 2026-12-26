/**
 * A moment in the reader's locale, to the minute: "28.10.2026, 12:20". A value that is no date
 * is shown as it came.
 */
export function formatMoment(iso: string, locale: string): string {
  const moment = new Date(iso);
  if (Number.isNaN(moment.getTime())) return iso;
  return moment.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
}

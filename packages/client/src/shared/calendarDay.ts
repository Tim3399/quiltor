/** The author's own calendar day, YYYY-MM-DD. Never by `toISOString`, which is the day in UTC. */
export function calendarDay(date: Date): string {
  const part = (value: number, length: number) => String(value).padStart(length, "0");
  return `${part(date.getFullYear(), 4)}-${part(date.getMonth() + 1, 2)}-${part(date.getDate(), 2)}`;
}

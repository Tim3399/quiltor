import { useEffect, useState } from "react";
import { calendarDay } from "../calendarDay";

/** How every part of the page that shows the day looks at it again. */
const looks = new Set<(now: Date) => void>();

/** The day of this moment, for what is noted under it; every part that shows the day follows. */
export function lookAtToday(): string {
  const now = new Date();
  for (const look of looks) look(now);
  return calendarDay(now);
}

/**
 * Today as the author's calendar has it, also on a page nobody touches: a timer waits for the
 * next local midnight. A sleeping computer stops timers, so the day is looked at again when the
 * page is shown, and with every word that is counted.
 */
export function useToday(): string {
  const [today, setToday] = useState(() => calendarDay(new Date()));

  useEffect(() => {
    let timer: number;
    const look = (now: Date) => {
      setToday(calendarDay(now));
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      window.clearTimeout(timer);
      // Never at once again, should the timer fire a moment early.
      timer = window.setTimeout(lookAtToday, Math.max(1000, midnight.getTime() - now.getTime()));
    };
    looks.add(look);
    look(new Date());
    document.addEventListener("visibilitychange", lookAtToday);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", lookAtToday);
      looks.delete(look);
    };
  }, []);

  return today;
}

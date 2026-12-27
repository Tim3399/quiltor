import { useEffect, useState } from "react";
import { calendarDay } from "../calendarDay";

/**
 * Today as the author's calendar has it, also on a page nobody touches: a timer waits for the
 * next local midnight. A sleeping computer stops timers, so the day is looked at again when the
 * page is shown.
 */
export function useToday(): string {
  const [today, setToday] = useState(() => calendarDay(new Date()));

  useEffect(() => {
    let timer: number;
    const look = () => {
      const now = new Date();
      setToday(calendarDay(now));
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      window.clearTimeout(timer);
      // Never at once again, should the timer fire a moment early.
      timer = window.setTimeout(look, Math.max(1000, midnight.getTime() - now.getTime()));
    };
    look();
    document.addEventListener("visibilitychange", look);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", look);
    };
  }, []);

  return today;
}

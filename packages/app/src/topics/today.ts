import { useEffect, useState } from "react";
import { subscribeToRelativeTimeTick } from "@/utils/relative-time-ticker";
import { dayNumber } from "./model";

/** Today's day number, kept current while a list stays open past midnight. */
export function useToday(): number {
  const [today, setToday] = useState(() => dayNumber(Date.now()));
  useEffect(() => subscribeToRelativeTimeTick("minute", () => setToday(dayNumber(Date.now()))), []);
  return today;
}

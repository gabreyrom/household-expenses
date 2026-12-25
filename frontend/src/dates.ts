// A "day" is always a New York calendar day as text, such as "2026-12-24".

const newYorkDay = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York", dateStyle: "short" });
const newYorkHour = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hourCycle: "h23" });

export const dayOf = (timestamp: string | Date): string => newYorkDay.format(new Date(timestamp));
export const today = (): string => dayOf(new Date());

// Calendar arithmetic happens at noon UTC, where no clock change can move a day.
const atNoonUtc = (day: string) => new Date(`${day}T12:00:00Z`);
const toDay = (date: Date) => date.toISOString().slice(0, 10);

export const addDays = (day: string, days: number): string =>
  toDay(new Date(atNoonUtc(day).getTime() + days * 86_400_000));

export const mondayOf = (day: string): string => addDays(day, -((atNoonUtc(day).getUTCDay() + 6) % 7));

/** The first day of the month that is `months` after the month of `day`. */
export const monthStart = (day: string, months = 0): string =>
  toDay(new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1 + months, 1, 12)));

export const formatDay = (
  day: string, options: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" },
): string => atNoonUtc(day).toLocaleDateString("en-US", { ...options, timeZone: "UTC" });

/** When something registered for this day happened: now if it is today, otherwise noon in New York. */
export function timestampFor(day: string): string {
  if (day === today()) return new Date().toISOString();
  // Noon is 16:00 UTC in summer and 17:00 in winter.
  const summer = new Date(`${day}T16:00:00Z`);
  return newYorkHour.format(summer) === "12" ? summer.toISOString() : `${day}T17:00:00.000Z`;
}

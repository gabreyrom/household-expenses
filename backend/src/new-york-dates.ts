const offsetFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  timeZoneName: "longOffset",
});

/** The UTC time at which a New York calendar day (YYYY-MM-DD) begins. */
export function newYorkMidnight(date: string): string {
  // 05:00 UTC is midnight or 1 a.m. in New York. Clocks change at 2 a.m., so
  // the offset at this moment is always the offset that applied at midnight.
  const offset = offsetFormat
    .formatToParts(new Date(`${date}T05:00:00Z`))
    .find(({ type }) => type === "timeZoneName")!
    .value.replace("GMT", "");
  return new Date(`${date}T00:00:00${offset}`).toISOString();
}

export function nextDay(date: string): string {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10);
}

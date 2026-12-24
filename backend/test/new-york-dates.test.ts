import assert from "node:assert/strict";
import { test } from "node:test";
import { newYorkMidnight, nextDay } from "../src/new-york-dates.ts";

test("New York midnight follows daylight saving time", () => {
  for (const [date, utc] of [
    ["2026-01-15", "2026-01-15T05:00:00.000Z"],
    ["2026-07-15", "2026-07-15T04:00:00.000Z"],
    ["2026-03-08", "2026-03-08T05:00:00.000Z"], // clocks go forward this day
    ["2026-03-09", "2026-03-09T04:00:00.000Z"],
    ["2026-11-01", "2026-11-01T04:00:00.000Z"], // clocks go back this day
    ["2026-11-02", "2026-11-02T05:00:00.000Z"],
    ["1900-01-01", "1900-01-01T05:00:00.000Z"],
  ] as const) assert.equal(newYorkMidnight(date), utc);
});

test("every day from 1970 to 2059 starts at 00:00:00 in New York", () => {
  const local = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "America/New_York", dateStyle: "short", timeStyle: "medium",
  });
  for (let day = "1970-01-01"; day < "2060-01-01"; day = nextDay(day)) {
    assert.equal(local.format(new Date(newYorkMidnight(day))), `${day} 00:00:00`);
  }
});

test("nextDay crosses months, years and leap days", () => {
  assert.equal(nextDay("2026-12-31"), "2027-01-01");
  assert.equal(nextDay("2028-02-28"), "2028-02-29");
  assert.equal(nextDay("2026-02-28"), "2026-03-01");
});

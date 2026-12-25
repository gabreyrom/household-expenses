import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays, dayOf, formatDay, mondayOf, monthStart, timestampFor, today } from "../../src/dates.ts";

test("days follow New York, not UTC or this device", () => {
  for (const [timestamp, day] of [
    ["2026-12-25T04:59:59.999Z", "2026-12-24"], ["2026-12-25T05:00:00.000Z", "2026-12-25"], // winter: UTC-5
    ["2026-07-01T03:59:59.999Z", "2026-06-30"], ["2026-07-01T04:00:00.000Z", "2026-07-01"], // summer: UTC-4
    ["2026-03-08T04:59:59Z", "2026-03-07"], ["2026-03-09T03:59:59Z", "2026-03-08"], // clocks go forward
    ["2026-11-01T03:59:59Z", "2026-10-31"], ["2026-11-02T04:59:59Z", "2026-11-01"], // clocks go back
    ["2027-01-01T04:59:59Z", "2026-12-31"],
  ] as const) assert.equal(dayOf(timestamp), day, timestamp);
});

test("earlier days are registered at noon in New York, on both sides of a clock change", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-24T18:30:15.123Z") });
  for (const [day, timestamp] of [
    ["2026-12-23", "2026-12-23T17:00:00.000Z"], ["2026-07-04", "2026-07-04T16:00:00.000Z"],
    ["2026-03-07", "2026-03-07T17:00:00.000Z"], ["2026-03-08", "2026-03-08T16:00:00.000Z"],
    ["2026-10-31", "2026-10-31T16:00:00.000Z"], ["2026-11-01", "2026-11-01T17:00:00.000Z"],
    ["2024-02-29", "2024-02-29T17:00:00.000Z"],
  ] as const) {
    assert.equal(timestampFor(day), timestamp);
    assert.equal(dayOf(timestampFor(day)), day);
  }
  assert.equal(timestampFor("2026-12-24"), "2026-12-24T18:30:15.123Z"); // today: right now
});

test("today is the New York day even when UTC is already tomorrow", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-25T03:00:00Z") });
  assert.equal(today(), "2026-12-24");
  assert.equal(timestampFor("2026-12-24"), "2026-12-25T03:00:00.000Z");
});

test("weeks start on Monday, and months and years roll over", () => {
  for (const [day, monday] of [
    ["2026-12-21", "2026-12-21"], ["2026-12-24", "2026-12-21"], ["2026-12-27", "2026-12-21"], ["2026-12-28", "2026-12-28"],
    ["2027-01-01", "2026-12-28"], ["2026-03-08", "2026-03-02"],
  ] as const) assert.equal(mondayOf(day), monday);
  assert.equal(monthStart("2026-01-31", -1), "2025-12-01");
  assert.equal(monthStart("2026-12-31", 1), "2027-01-01");
  assert.equal(monthStart("2026-03-31", -1), "2026-02-01");
  assert.equal(addDays("2026-03-07", 2), "2026-03-09");
  assert.equal(addDays("2024-02-28", 1), "2024-02-29");
  assert.equal(formatDay("2026-12-24"), "Dec 24");
});

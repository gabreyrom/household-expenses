import assert from "node:assert/strict";
import { test } from "node:test";
import { cumulativeMonth, scaleAroundZero, spendingByMerchant, spendingByPeriod } from "../../src/analytics.ts";

const TODAY = "2026-12-24"; // a Thursday
const item = (day: string, amount_cents: number, merchant = "Target") => ({ day, amount_cents, merchant });

test("months include their first and last days and nothing else", () => {
  const items = [item("2026-12-01", 100), item("2026-11-30", 10), item("2026-11-01", 1), item("2026-10-31", 5000)];
  const months = spendingByPeriod(items, "monthly", TODAY, 0);
  assert.deepEqual(months.map(({ start, total }) => [start, total]), [
    ["2026-12-01", 100], ["2026-11-01", 11], ["2026-10-01", 5000], ["2026-09-01", 0], ["2026-08-01", 0], ["2026-07-01", 0],
  ]);
  assert.equal(spendingByPeriod(items, "monthly", TODAY, 6)[0]!.start, "2026-06-01");
});

test("weeks run from Monday to Sunday, across months and years", () => {
  const items = [item("2026-12-27", 1), item("2026-12-21", 2), item("2026-12-20", 30), item("2026-12-14", 40)];
  const weeks = spendingByPeriod(items, "weekly", TODAY, 0);
  assert.deepEqual(weeks.slice(0, 2).map(({ start, total }) => [start, total]), [["2026-12-21", 3], ["2026-12-14", 70]]);
  const newYear = spendingByPeriod([item("2026-12-31", 5), item("2027-01-01", 6)], "weekly", "2027-01-02", 0)[0]!;
  assert.deepEqual([newYear.start, newYear.total], ["2026-12-28", 11]);
});

test("every record falls in exactly one period", () => {
  const items = Array.from({ length: 400 }, (_, i) =>
    item(new Date(Date.UTC(2026, 11, 24 - i, 12)).toISOString().slice(0, 10), 1));
  for (const period of ["monthly", "weekly"] as const) {
    const count = period === "weekly" ? 60 : 15;
    const total = spendingByPeriod(items, period, TODAY, 0, count).reduce((sum, { total }) => sum + total, 0);
    assert.equal(total, 400);
  }
});

test("refunds reduce totals, and merchants can be negative", () => {
  const items = [item("2026-12-02", 1000), item("2026-12-03", -2500), item("2026-12-04", 700, "CVS")];
  assert.equal(spendingByPeriod(items, "monthly", TODAY, 0)[0]!.total, -800);
  assert.deepEqual(spendingByMerchant(items), [["CVS", 700], ["Target", -1500]]);
  assert.deepEqual(spendingByMerchant([]), []);
});

test("the cumulative chart has one point per day and ends at the month's total", () => {
  const totals = cumulativeMonth(
    [item("2026-12-01", 100), item("2026-12-03", 50), item("2026-12-03", -200), item("2026-11-30", 999)], "2026-12-04");
  assert.deepEqual(totals, [0, 100, 100, -50, -50]);
  assert.deepEqual(cumulativeMonth([], "2026-12-01"), [0, 0]);
});

test("cents stay exact over many additions", () => {
  const items = Array.from({ length: 10_000 }, () => item("2026-12-02", 1010));
  assert.equal(spendingByPeriod(items, "monthly", TODAY, 0)[0]!.total, 10_100_000);
});

test("bars share one scale around zero", () => {
  const mixed = scaleAroundZero([300, -100, 0], 400);
  assert.deepEqual([mixed.below, mixed.size(300), mixed.size(-100), mixed.size(0)], [100, 300, 100, 0]);
  const positive = scaleAroundZero([50, 100], 147);
  assert.deepEqual([positive.below, positive.size(100)], [0, 147]);
  const negative = scaleAroundZero([-50], 147);
  assert.deepEqual([negative.below, negative.size(-50)], [147, 147]);
  assert.deepEqual([scaleAroundZero([0, 0], 147).size(0), scaleAroundZero([], 147).below], [0, 0]);
});

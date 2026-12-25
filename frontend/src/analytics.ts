import { addDays, mondayOf, monthStart } from "./dates.ts";

/** An active expense or refund. `merchant` is already the normalized name. */
export type Spending = { day: string; merchant: string; amount_cents: number };
export type Period = "monthly" | "weekly";

const sum = (items: Spending[]) => items.reduce((total, item) => total + item.amount_cents, 0);

const periodStart = (period: Period, today: string, ago: number) =>
  period === "weekly" ? addDays(mondayOf(today), -7 * ago) : monthStart(today, -ago);

/** `count` consecutive periods, newest first, starting `offset` periods ago. */
export function spendingByPeriod<T extends Spending>(items: T[], period: Period, today: string, offset: number, count = 6) {
  return Array.from({ length: count }, (_, i) => {
    const start = periodStart(period, today, offset + i);
    const next = periodStart(period, today, offset + i - 1);
    const included = items.filter(({ day }) => day >= start && day < next);
    return { start, items: included, total: sum(included) };
  });
}

/** Net amount per merchant, largest first. Refunds can make one negative. */
export function spendingByMerchant(items: Spending[]): [merchant: string, cents: number][] {
  const totals = new Map<string, number>();
  for (const { merchant, amount_cents } of items) {
    totals.set(merchant, (totals.get(merchant) ?? 0) + amount_cents);
  }
  return [...totals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** The month's running total: zero, then the total at the end of each day up to today. */
export function cumulativeMonth(items: Spending[], today: string): number[] {
  const month = items.filter(({ day }) => day >= monthStart(today) && day <= today);
  const totals = [0];
  for (let day = monthStart(today); day <= today; day = addDays(day, 1)) {
    totals.push(totals.at(-1)! + sum(month.filter((item) => item.day === day)));
  }
  return totals;
}

/** Shares a length between the largest positive and largest negative value, around zero. */
export function scaleAroundZero(values: number[], length: number) {
  const highest = Math.max(0, ...values);
  const lowest = Math.max(0, ...values.map((value) => -value));
  const unit = length / (highest + lowest || 1);
  return { below: lowest * unit, size: (value: number) => Math.abs(value) * unit };
}

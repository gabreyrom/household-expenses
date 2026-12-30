import assert from "node:assert/strict";
import { test } from "node:test";
import { type Change, estimateAfter } from "../../frontend/src/estimate.ts";
import { call, dashboard, expectStatus, getBalances, newBody, newSettlement } from "./helpers.ts";

// The dashboard previews balances before a change. Real changes must then agree.
test("the dashboard's estimates match the balance after every real change", async () => {
  const dollars = (cents: number) => (cents / 100).toFixed(2);
  const run = (method: string, path: string, body?: object) => expectStatus(200, call(dashboard(1), method, path, body));
  const check = async (change: Change, apply: () => Promise<unknown>) => {
    const estimate = estimateAfter(await getBalances(), change);
    await apply();
    assert.deepEqual(estimate, (await getBalances()).outstanding, JSON.stringify(change));
  };
  // Odd amounts, refunds, and totals that cross zero exercise the rounding.
  for (const [i, cents] of [10001, 1, -1, 3, -20007, 333, 1, 1, 9999, -101].entries()) {
    const paid_by = (i % 2) + 1;
    const body = newBody({ paid_by, amount: dollars(cents) });
    const path = `/transactions/${body.transaction_id}`;
    await check({ kind: "expense", paid_by, cents, user_1_percent: 50 }, () =>
      expectStatus(201, call(dashboard(1), "POST", "/transactions", body)));
    // Every third transaction keeps 50/50, so both kinds exist together.
    const user_1_percent = [50, 35, 100, 50, 0, 95][i % 6]!;
    await run("PUT", `${path}/split`, { user_1_percent });
    await check({ kind: "expense", paid_by, cents: -cents, user_1_percent }, () => run("DELETE", path));
    await check({ kind: "expense", paid_by, cents, user_1_percent }, () => run("POST", `${path}/restore`));

    const [from, to] = i % 3 ? [2, 1] : [1, 2];
    const amount = 77 * (i + 1);
    const settlement = newSettlement(from, to, dollars(amount), { confirmed_overpayment_cents: amount });
    await check({ kind: "settlement", from, to, cents: amount }, () =>
      expectStatus(201, call(dashboard(1), "POST", "/settlements", settlement)));
    if (i % 2) {
      await check({ kind: "settlement", from, to, cents: -amount }, () =>
        run("DELETE", `/settlements/${settlement.settlement_id}`));
    }
  }
});

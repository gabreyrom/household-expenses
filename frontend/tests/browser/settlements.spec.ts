import { button, expect, field, isCall, notice, openApp, type Page, type Server, sheet, test } from "./fixtures.ts";

/** Gabriel spent $100, so Conner owes $50. */
async function owing(page: Page, server: Server) {
  await server.expenses({ cents: 10000, paid_by: 1 });
  await openApp(page, server, { tab: "settlements" });
}
const review = async (page: Page, amount?: string) => {
  await button(page, "Settle up").click();
  if (amount) await field(page, "amount").fill(amount);
  await button(page, "Review payment").click();
  await expect(button(page, "Confirm payment")).toBeVisible();
};
const recordBodies = (page: Page) => {
  const bodies: any[] = [];
  page.on("request", (request) => { if (isCall("POST", "/settlements")(request)) bodies.push(request.postDataJSON()); });
  return bodies;
};

test("a full payment is suggested, confirmed and sent as Zelle", async ({ page, server }) => {
  await owing(page, server);
  const bodies = recordBodies(page);
  await button(page, "Settle up").click();
  await expect(field(page, "from")).toHaveValue("2");
  await expect(field(page, "amount")).toHaveValue("50.00");
  await expect(sheet(page)).not.toContainText(/method|zelle/i);
  await expect(sheet(page).locator("select")).toHaveCount(1);
  await button(page, "Review payment").click();
  await expect(sheet(page)).toContainText("Estimate after paymentAll settled");
  await expect(sheet(page).getByRole("checkbox")).toHaveCount(0);
  expect(await server.rows("settlements")).toEqual([]); // nothing before the confirmation
  await button(page, "Confirm payment").click();
  await expect(notice(page)).toHaveText("Payment recorded");
  await expect(page.locator(".wallet")).toContainText("All settled");
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toMatchObject({ payment_method: "zelle", amount: "50.00", from_user_id: 2, to_user_id: 1 });
  await expect(page.locator("#results .row")).toContainText("Conner → Gabriel");
});

test("a partial payment leaves the rest outstanding", async ({ page, server }) => {
  await owing(page, server);
  await review(page, "20");
  await expect(sheet(page)).toContainText("Conner owes Gabriel $30.00");
  await button(page, "Confirm payment").click();
  await expect(page.locator(".wallet .big")).toHaveText("$30.00");
});

test("an overpayment needs its own confirmation", async ({ page, server }) => {
  await owing(page, server);
  const bodies = recordBodies(page);
  await review(page, "65");
  await expect(sheet(page)).toContainText("Confirm overpayment of $15.00");
  await expect(sheet(page)).toContainText("Gabriel owes Conner $15.00");
  await button(page, "Confirm payment").click(); // the box is required
  await page.waitForTimeout(200);
  expect(bodies).toEqual([]);
  await sheet(page).getByRole("checkbox").check();
  await button(page, "Confirm payment").click();
  await expect(page.locator(".wallet")).toContainText("Gabriel owes Conner");
  expect(bodies).toHaveLength(1);
  expect(bodies[0].confirmed_overpayment_cents).toBe(1500);
});

test("paying in the wrong direction counts as an overpayment", async ({ page, server }) => {
  await owing(page, server);
  await button(page, "Settle up").click();
  await field(page, "from").selectOption("1");
  await field(page, "amount").fill("10");
  await button(page, "Review payment").click();
  await expect(sheet(page)).toContainText("Confirm overpayment of $10.00");
});

const recent = () => new Date(Date.now() - 60_000).toISOString();

test("a duplicate warning keeps the same ID and needs a confirmation", async ({ page, server }) => {
  await owing(page, server);
  await server.payments({ cents: 1000, created: recent(), id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" });
  await button(page, "Refresh").click();
  await expect(page.locator("#results .row")).toHaveCount(1);
  const bodies = recordBodies(page);
  await review(page, "10");
  await button(page, "Confirm payment").click();
  await expect(sheet(page)).toContainText("The same payment was registered in the last five minutes.");
  await expect(sheet(page)).toContainText("Same payment registered by Gabriel at");
  await expect(sheet(page)).not.toContainText("overpayment");
  expect(await server.rows("settlements")).toHaveLength(1);
  await sheet(page).getByRole("checkbox").check();
  await button(page, "Confirm payment").click();
  await expect(notice(page)).toHaveText("Payment recorded");
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toEqual({ ...bodies[0], confirmed_duplicate_ids: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"] });
  expect(await server.rows("settlements")).toHaveLength(2);
});

test("both warnings can appear together, and both must be confirmed", async ({ page, server }) => {
  await owing(page, server);
  await button(page, "Settle up").click();
  await button(page, "Review payment").click();
  await expect(sheet(page).getByRole("checkbox")).toHaveCount(0);
  // Meanwhile, the other person registers the same payment from their phone.
  await server.payments({ cents: 5000, created: recent() });
  const bodies = recordBodies(page);
  await button(page, "Confirm payment").click();
  await expect(sheet(page).getByRole("checkbox")).toHaveCount(2);
  await expect(sheet(page)).toContainText("Confirm overpayment of $50.00");
  await expect(sheet(page)).toContainText("This is a separate, matching payment.");
  await sheet(page).getByRole("checkbox").first().check();
  await button(page, "Confirm payment").click();
  await page.waitForTimeout(200);
  expect(bodies).toHaveLength(1);
  await sheet(page).getByRole("checkbox").last().check();
  await button(page, "Confirm payment").click();
  await expect(notice(page)).toHaveText("Payment recorded");
  expect(bodies[1].settlement_id).toBe(bodies[0].settlement_id);
  expect(await server.rows("settlements")).toHaveLength(2);
});

test("if the balance changes after the review, the new overpayment is asked about", async ({ page, server }) => {
  await owing(page, server);
  await review(page);
  await server.payments({ cents: 2000 }); // old enough not to be a duplicate
  await button(page, "Confirm payment").click();
  await expect(sheet(page)).toContainText("The balance changed. Check the overpayment.");
  await expect(sheet(page)).toContainText("Confirm overpayment of $20.00");
  expect(await server.rows("settlements")).toHaveLength(1);
});

test("a lost answer is retried with the same payment and saved once", async ({ page, server }) => {
  await owing(page, server);
  const bodies = recordBodies(page);
  let lose = true;
  await page.route("**/settlements", async (route) => {
    if (route.request().method() !== "POST" || !lose) return route.fallback();
    lose = false;
    await route.fetch();
    return route.abort();
  });
  await review(page);
  await button(page, "Confirm payment").click();
  await expect(sheet(page).getByRole("alert")).toContainText("will not duplicate it");
  await expect(button(page, "Back")).toBeDisabled();
  await button(page, "Try again").click();
  await expect(notice(page)).toHaveText("Payment recorded");
  expect(bodies[1]).toEqual(bodies[0]);
  expect(await server.rows("settlements")).toHaveLength(1);
});

test("going back keeps the entries and the ID", async ({ page, server }) => {
  await owing(page, server);
  await button(page, "Settle up").click();
  await field(page, "amount").fill("12.50");
  await field(page, "day").fill("2026-07-04");
  await button(page, "Review payment").click();
  await button(page, "Back").click();
  await expect(field(page, "amount")).toHaveValue("12.50");
  await expect(field(page, "day")).toHaveValue("2026-07-04");
  await button(page, "Review payment").click();
  await button(page, "Confirm payment").click();
  await expect(notice(page)).toHaveText("Payment recorded");
  expect((await server.rows("settlements"))[0]).toMatchObject({ amount_cents: 1250, date_timestamp: "2026-07-04T16:00:00.000Z" });
});

test("a failed review keeps the form, and invalid amounts are refused", async ({ page, server }) => {
  await owing(page, server);
  await button(page, "Settle up").click();
  for (const amount of ["-5", "0", "x"]) {
    await field(page, "amount").fill(amount);
    await button(page, "Review payment").click();
    await expect(sheet(page).getByRole("alert")).toHaveText("Enter a valid amount above zero.");
  }
  await field(page, "amount").fill("5");
  await page.route("**/balances", (route) => route.abort());
  await button(page, "Review payment").click();
  await expect(sheet(page).getByRole("alert")).toContainText("No connection");
  await expect(field(page, "amount")).toHaveValue("5");
});

test("history shows 10 per page, older methods, and supports delete and restore", async ({ page, server }) => {
  await server.expenses({ cents: 10000, paid_by: 1 });
  await server.payments(...Array.from({ length: 12 }, (_, i) => ({
    cents: 100, at: new Date(Date.UTC(2026, 10, 1 + i, 17)).toISOString(), method: i === 11 ? "bank_transfer" : "cash",
  })));
  await openApp(page, server, { tab: "settlements" });
  const rows = page.locator("#results .row");
  await expect(rows).toHaveCount(10);
  await expect(rows.first()).toContainText("Nov 12 · Bank transfer");
  await expect(page.locator(".pages small")).toHaveText("1–10 of 12");
  await expect(page.locator(".wallet .big")).toHaveText("$38.00");
  await rows.first().click();
  await button(page, "Delete").click();
  await expect(sheet(page)).toContainText("Estimate after deleting · Conner owes Gabriel $39.00");
  await button(page, "Confirm deletion").click();
  await expect(page.locator(".wallet .big")).toHaveText("$39.00");
  await page.getByLabel("Status").selectOption("deleted");
  await expect(rows).toHaveCount(1);
  await rows.click();
  await button(page, "Restore").click();
  await button(page, "Confirm restore").click();
  await expect(page.locator(".wallet .big")).toHaveText("$38.00");
});

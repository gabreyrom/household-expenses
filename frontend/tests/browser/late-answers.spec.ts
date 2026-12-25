import type { Route } from "@playwright/test";
import { button, expect, field, isCall, notice, openApp, type Page, sheet, test } from "./fixtures.ts";

// A sheet can be dismissed, and another one opened, while its request is still
// running. The late answer must never touch the newer sheet.

/** Holds the first matching request until the test releases it with an answer. */
async function hold(page: Page, method: string, path: string) {
  let answer!: (how: (route: Route) => Promise<unknown>) => void;
  const decided = new Promise<(route: Route) => Promise<unknown>>((done) => { answer = done; });
  let first = true;
  await page.route(`**${path}`, async (route) => {
    if (!first || !isCall(method, path)(route.request())) return route.fallback();
    first = false;
    await (await decided)(route);
  });
  return answer;
}
const succeed = (route: Route) => route.continue();
const refuse = (status: number, code: string, details?: object) => (route: Route) =>
  route.fulfill({ status, json: { success: false, error: { code, message: "Synthetic refusal.", details } } });
const loseAnswer = async (route: Route) => { await route.fetch(); await route.abort(); };

async function fillExpense(page: Page, merchant: string, amount: string) {
  await field(page, "merchant").selectOption(merchant);
  await field(page, "amount").fill(amount);
}

/** Starts saving a $12.34 expense, dismisses it, and begins another one. */
async function saveThenDraft(page: Page) {
  await button(page, "Add").click();
  await fillExpense(page, "Target", "12.34");
  await button(page, "Save expense").click();
  await expect(button(page, "Saving…")).toBeVisible();
  await button(page, "Close").click();
  await button(page, "Add").click();
  await fillExpense(page, "CVS", "56.78");
}

async function expectDraft(page: Page) {
  await expect(sheet(page)).toBeVisible();
  await expect(field(page, "merchant")).toHaveValue("CVS");
  await expect(field(page, "amount")).toHaveValue("56.78");
  await expect(field(page, "amount")).toBeEnabled();
  await expect(button(page, "Save expense")).toBeEnabled();
}

/** Messages must be in front of the open sheet, not behind it. */
async function expectMessage(page: Page, text: string) {
  await expect(notice(page)).toHaveText(text);
  await expect(sheet(page).locator("#notice")).toBeVisible();
}

test("a late success keeps the newer draft, refreshes the figures, and both are saved once", async ({ page, server }) => {
  await openApp(page, server);
  const answer = await hold(page, "POST", "/transactions");
  await saveThenDraft(page);
  answer(succeed);
  await expect(page.locator(".monthly .big")).toHaveText("$12.34"); // refreshed behind the sheet
  await expectDraft(page);
  await expectMessage(page, "Expense added");
  await button(page, "Save expense").click();
  await expect(sheet(page)).toBeHidden();
  await expect(page.locator(".monthly .big")).toHaveText("$69.12");
  expect((await server.rows("transactions")).map((row) => row.amount_cents).sort()).toEqual([1234, 5678]);
});

test("a late refusal keeps the newer draft and says that the first was not saved", async ({ page, server }) => {
  await openApp(page, server);
  const answer = await hold(page, "POST", "/transactions");
  await saveThenDraft(page);
  answer(refuse(400, "INVALID_AMOUNT"));
  await expectMessage(page, "That was not saved.");
  await expectDraft(page);
  await expect(sheet(page).getByRole("alert")).toHaveCount(0);
});

test("a late unclear result keeps the newer draft and shows what was really saved", async ({ page, server }) => {
  await openApp(page, server);
  const answer = await hold(page, "POST", "/transactions");
  await saveThenDraft(page);
  answer(loseAnswer);
  await expectMessage(page, "That may not have been saved. Check the list.");
  await expect(page.locator(".monthly .big")).toHaveText("$12.34");
  await expectDraft(page);
  expect(await server.rows("transactions")).toHaveLength(1);
});

test("Record a payment, pressed while an expense is being saved, stays open", async ({ page, server }) => {
  await openApp(page, server);
  const answer = await hold(page, "POST", "/transactions");
  await button(page, "Add").click();
  await fillExpense(page, "Target", "12.34");
  await button(page, "Save expense").click();
  await button(page, "Record a payment").click(); // replaces the sheet without closing it
  await field(page, "amount").fill("9.99");
  answer(succeed);
  await expect(page.locator(".monthly .big")).toHaveText("$12.34");
  await expect(sheet(page).getByRole("heading")).toHaveText("Record payment");
  await expect(field(page, "amount")).toHaveValue("9.99");
});

test("replacing a sheet with an unclear result still refreshes the figures", async ({ page, server }) => {
  await openApp(page, server);
  const answer = await hold(page, "POST", "/transactions");
  answer(loseAnswer);
  await button(page, "Add").click();
  await fillExpense(page, "Target", "12.34");
  await button(page, "Save expense").click();
  await expect(button(page, "Try again")).toBeVisible();
  await button(page, "Record a payment").click();
  await field(page, "amount").fill("9.99");
  await expect(page.locator(".monthly .big")).toHaveText("$12.34");
  await expect(field(page, "amount")).toHaveValue("9.99");
});

for (const [name, how, message] of [
  ["success", succeed, "Payment recorded"],
  ["duplicate warning", refuse(409, "POTENTIAL_DUPLICATE_SETTLEMENT", { matching_settlements: [] }), "That was not saved."],
  ["overpayment warning", refuse(409, "OVERPAYMENT_CONFIRMATION_REQUIRED", { overpayment_cents: 100 }), "That was not saved."],
] as const) {
  test(`a payment's late ${name} does not replace a newer form`, async ({ page, server }) => {
    await server.expenses({ cents: 10000 });
    await openApp(page, server);
    const answer = await hold(page, "POST", "/settlements");
    await button(page, "Settle up").click();
    await button(page, "Review payment").click();
    await button(page, "Confirm payment").click();
    await expect(button(page, "Saving…")).toBeVisible();
    await button(page, "Close").click();
    await button(page, "Add").click();
    await fillExpense(page, "CVS", "56.78");
    answer(how);
    await expectMessage(page, message);
    if (how === succeed) await expect(page.locator(".wallet")).toContainText("All settled");
    await expectDraft(page);
  });
}

for (const [name, how, message] of [
  ["success", succeed, "Moved to deleted"], ["refusal", refuse(404, "TRANSACTION_NOT_FOUND"), "That was not saved."],
] as const) {
  test(`a deletion's late ${name} does not close a newer form`, async ({ page, server }) => {
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    await server.expenses({ id });
    await openApp(page, server);
    const answer = await hold(page, "DELETE", `/transactions/${id}`);
    await page.locator(".list .row").click();
    await button(page, "Delete").click();
    await button(page, "Confirm deletion").click();
    await button(page, "Close").click();
    await button(page, "Add").click();
    await fillExpense(page, "CVS", "56.78");
    answer(how);
    await expectMessage(page, message);
    if (how === succeed) await expect(page.locator(".list .row")).toHaveCount(0);
    await expectDraft(page);
  });
}

test("a late failed payment review does not touch a newer form", async ({ page, server }) => {
  await server.expenses({ cents: 10000 });
  await openApp(page, server);
  for (const how of [succeed, refuse(503, "DATABASE_UNAVAILABLE")]) {
    const answer = await hold(page, "GET", "/balances");
    await button(page, "Settle up").click();
    await button(page, "Review payment").click();
    await button(page, "Close").click();
    await button(page, "Add").click();
    await fillExpense(page, "CVS", "56.78");
    const answered = page.waitForResponse("**/balances");
    answer(how);
    await answered;
    await page.waitForTimeout(150);
    await expectDraft(page);
    await button(page, "Close").click();
    await page.unroute("**/balances");
  }
});

test("a late failed sign-out is reported over the newer form", async ({ page, server }) => {
  await openApp(page, server);
  const answer = await hold(page, "POST", "/auth/logout");
  await button(page, "Profile: Gabriel").click();
  await button(page, "Sign out").click();
  await button(page, "Close").click();
  await button(page, "Add").click();
  await fillExpense(page, "CVS", "56.78");
  answer((route) => route.abort());
  await expectMessage(page, "You are still signed in. Check your connection and try again.");
  await expectDraft(page);
});

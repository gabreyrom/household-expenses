import { button, expect, field, isCall, notice, openApp, type Page, sheet, test } from "./fixtures.ts";

const rowsOf = (page: Page) => page.locator("#results .row");
const names = (page: Page) => page.locator("#results .desc b");
const save = (page: Page) => sheet(page).locator("button.primary");

async function fillExpense(page: Page, merchant: string, amount: string, custom?: string) {
  await field(page, "merchant").selectOption(merchant);
  if (custom !== undefined) await field(page, "custom").fill(custom);
  await field(page, "amount").fill(amount);
}

test("the merchant menu has the approved options and only Other asks for a name", async ({ page, server }) => {
  await openApp(page, server);
  await button(page, "Add").click();
  await expect(field(page, "merchant").locator("option")).toHaveText([
    "Select a merchant", "Trader Joe's", "Whole Foods", "Target", "CVS", "Duane Reade", "Other",
  ]);
  await expect(field(page, "custom")).toBeHidden();
  await field(page, "merchant").selectOption("Other");
  await expect(field(page, "custom")).toBeVisible();
  await field(page, "custom").fill("Ignored Shop");
  await field(page, "merchant").selectOption("CVS");
  await expect(field(page, "custom")).toBeHidden();
  await field(page, "amount").fill("5");
  await save(page).click();
  await expect(notice(page)).toHaveText("Expense added");
  expect((await server.rows("transactions")).map((row) => row.merchant)).toEqual(["CVS"]);
});

test("Other needs a real name, and known names become canonical", async ({ page, server }) => {
  await openApp(page, server);
  for (const [typed, stored] of [["  Joe’s   Pizza ", "Joe’s Pizza"], ["trader joes", "Trader Joe's"]]) {
    await button(page, "Add").click();
    await fillExpense(page, "Other", "10", "  ");
    await save(page).click();
    await expect(sheet(page).getByRole("alert")).toHaveText("Enter the merchant's name.");
    await field(page, "custom").fill("other");
    await save(page).click();
    await expect(sheet(page).getByRole("alert")).toHaveText("Enter the merchant's name.");
    await field(page, "custom").fill(typed!);
    await save(page).click();
    await expect(sheet(page)).toBeHidden();
    await expect(page.locator(".list .desc b").getByText(stored!, { exact: true })).toBeVisible();
  }
  expect((await server.rows("transactions")).map((row) => row.merchant).sort()).toEqual(["Joe’s Pizza", "Trader Joe's"]);
});

test("registers for the signed-in person by default, today at the current time", async ({ page, server }) => {
  await openApp(page, server, { user: 2 });
  await button(page, "Add").click();
  await expect(field(page, "paid_by")).toHaveValue("2");
  await fillExpense(page, "Target", "1,084.50");
  const before = Date.now();
  await save(page).click();
  await expect(notice(page)).toHaveText("Expense added");
  const [row] = await server.rows("transactions");
  expect(row).toMatchObject({ user_id: 2, paid_by: 2, merchant: "Target", amount_cents: 108450 });
  expect(Math.abs(Date.parse(row.date_timestamp) - before)).toBeLessThan(10_000);
  await expect(page.locator(".wallet .big")).toHaveText("$542.25"); // refreshed from the server
});

test("registers a refund for the other person on an earlier day, at noon in New York", async ({ page, server }) => {
  await openApp(page, server);
  await button(page, "Add").click();
  await fillExpense(page, "Whole Foods", "35.25");
  await button(page, "Switch between expense and refund").click();
  await expect(field(page, "amount")).toHaveValue("-35.25");
  await field(page, "paid_by").selectOption("2");
  await field(page, "day").fill("2026-07-04");
  await save(page).click();
  await expect(page.locator(".list .amt")).toHaveText("-$35.25");
  expect((await server.rows("transactions"))[0]).toMatchObject({
    user_id: 1, paid_by: 2, amount_cents: -3525, date_timestamp: "2026-07-04T16:00:00.000Z",
  });
});

test("invalid amounts and future dates are explained and nothing is sent", async ({ page, server }) => {
  await openApp(page, server);
  let sent = 0;
  page.on("request", (request) => { if (isCall("POST", "/transactions")(request)) sent++; });
  await button(page, "Add").click();
  for (const amount of ["0", "abc", "1.234", "-"]) {
    await fillExpense(page, "Target", amount);
    await save(page).click();
    await expect(sheet(page).getByRole("alert")).toHaveText("Enter a valid, nonzero amount.");
  }
  await field(page, "amount").fill("5");
  await field(page, "day").evaluate((input: HTMLInputElement) => { input.removeAttribute("max"); input.value = "2990-01-01"; });
  await save(page).click();
  await expect(sheet(page).getByRole("alert")).toHaveText("Choose a date up to today.");
  expect(sent).toBe(0);
});

// --- Unclear results and retries ---

test("after a lost answer, trying again sends the same request and saves once", async ({ page, server }) => {
  await openApp(page, server);
  const bodies: any[] = [];
  let lose = true;
  await page.route("**/transactions", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    bodies.push(route.request().postDataJSON());
    if (!lose) return route.continue();
    lose = false;
    await route.fetch(); // the server saves it, but the answer never arrives
    return route.abort();
  });
  await button(page, "Add").click();
  await fillExpense(page, "Target", "12.34");
  await save(page).click();
  await expect(sheet(page).getByRole("alert")).toContainText("will not duplicate it");
  await expect(field(page, "amount")).toHaveValue("12.34");
  await expect(field(page, "amount")).toBeDisabled(); // the retry must be identical
  await expect(button(page, "Cancel")).toBeVisible();
  await button(page, "Try again").click();
  await expect(notice(page)).toHaveText("Expense added");
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toEqual(bodies[0]);
  expect(await server.rows("transactions")).toHaveLength(1);
});

test("cancelling an unclear save shows what was really saved", async ({ page, server }) => {
  await openApp(page, server);
  await page.route("**/transactions", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    await route.fetch();
    return route.fulfill({ status: 503, body: "<html>error</html>" });
  });
  await button(page, "Add").click();
  await fillExpense(page, "Target", "12.34");
  await save(page).click();
  await button(page, "Cancel").click();
  await expect(page.locator(".list .amt")).toHaveText("$12.34");
});

test("a refusal keeps the form, and correcting it keeps the same ID", async ({ page, server }) => {
  await openApp(page, server);
  const ids: string[] = [];
  let refuse = true;
  await page.route("**/transactions", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    ids.push(route.request().postDataJSON().transaction_id);
    if (!refuse) return route.continue();
    refuse = false;
    return route.fulfill({ status: 400, json: { success: false, error: { code: "INVALID_AMOUNT", message: "Synthetic refusal." } } });
  });
  await button(page, "Add").click();
  await fillExpense(page, "Other", "12.34", "Corner Shop");
  await save(page).click();
  await expect(sheet(page).getByRole("alert")).toHaveText("Synthetic refusal.");
  await expect(field(page, "custom")).toHaveValue("Corner Shop");
  await expect(field(page, "custom")).toBeEnabled();
  await field(page, "amount").fill("12.35");
  await save(page).click();
  await expect(notice(page)).toHaveText("Expense added");
  expect(ids[1]).toBe(ids[0]);
});

test("a conflict never creates a second record or a new ID", async ({ page, server }) => {
  await openApp(page, server);
  const ids: string[] = [];
  await page.route("**/transactions", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    ids.push(route.request().postDataJSON().transaction_id);
    return route.fulfill({ status: 409, json: { success: false, error: { code: "TRANSACTION_CONFLICT", message: "Already used." } } });
  });
  await button(page, "Add").click();
  await fillExpense(page, "Target", "1");
  await save(page).click();
  await expect(sheet(page).getByRole("alert")).toHaveText("Already used.");
  await expect(save(page)).toBeDisabled();
  expect(ids).toHaveLength(1);
});

test("pressing Save repeatedly sends one request", async ({ page, server }) => {
  await openApp(page, server);
  await button(page, "Add").click();
  await fillExpense(page, "Target", "7");
  await sheet(page).locator("form").evaluate((form: HTMLFormElement) => {
    for (let i = 0; i < 5; i++) form.requestSubmit(form.querySelector<HTMLButtonElement>(".primary:not(:disabled)") ?? undefined);
  });
  await expect(notice(page)).toHaveText("Expense added");
  expect(await server.rows("transactions")).toHaveLength(1);
});

test("a saved change followed by a failed refresh is reported as saved", async ({ page, server }) => {
  await openApp(page, server);
  await button(page, "Add").click();
  await fillExpense(page, "Target", "7");
  await page.route("**/balances", (route) => route.abort());
  await save(page).click();
  await expect(notice(page)).toHaveText("Expense added");
  await expect(page.locator(".banner")).toContainText("Saved, but the figures below could not be updated.");
  await page.unroute("**/balances");
  await button(page, "Try again").click();
  await expect(page.locator(".banner")).toBeHidden();
  await expect(page.locator(".list .amt")).toHaveText("$7.00");
});

// --- Editing, deleting, restoring ---

test("editing sends only what changed and keeps the original time and owner", async ({ page, server }) => {
  await server.expenses({ merchant: "trader joe’s", at: "2026-12-10T03:21:09.123Z", by: 2, paid_by: 2, cents: 5000 });
  await openApp(page, server);
  await page.locator(".list .row").click();
  await button(page, "Edit expense").click();
  await expect(field(page, "merchant")).toHaveValue("Trader Joe's");
  await expect(field(page, "day")).toHaveValue("2026-12-09"); // the New York day
  await save(page).click();
  await expect(sheet(page).getByRole("alert")).toHaveText("Nothing was changed.");

  await field(page, "amount").fill("60");
  const patch = page.waitForRequest((request) => request.method() === "PATCH");
  await save(page).click();
  expect((await patch).postDataJSON()).toEqual({ amount: "60.00" });
  await expect(notice(page)).toHaveText("Expense updated");
  expect((await server.rows("transactions"))[0]).toMatchObject({
    merchant: "trader joe’s", date_timestamp: "2026-12-10T03:21:09.123Z", user_id: 2, paid_by: 2, amount_cents: 6000,
  });

  await page.locator(".list .row").click();
  await button(page, "Edit expense").click();
  await field(page, "day").fill("2026-12-08");
  await field(page, "paid_by").selectOption("1");
  await save(page).click();
  await expect(sheet(page)).toBeHidden();
  expect((await server.rows("transactions"))[0]).toMatchObject({ date_timestamp: "2026-12-08T17:00:00.000Z", paid_by: 1, user_id: 2 });
});

test("a custom merchant opens with Other selected and its name filled in", async ({ page, server }) => {
  await server.expenses({ merchant: "Corner Shop" });
  await openApp(page, server);
  await page.locator(".list .row").click();
  await button(page, "Edit expense").click();
  await expect(field(page, "merchant")).toHaveValue("Other");
  await expect(field(page, "custom")).toHaveValue("Corner Shop");
  await field(page, "merchant").selectOption("Duane Reade");
  await save(page).click();
  await expect(page.locator(".list .desc b")).toHaveText("Duane Reade");
});

test("deleting and restoring need a confirmation, with a correct estimate", async ({ page, server }) => {
  await server.expenses({ merchant: "Target", cents: 10001, paid_by: 2 }, { merchant: "CVS", cents: 3000, paid_by: 1 });
  await openApp(page, server, { tab: "transactions" });
  await rowsOf(page).filter({ hasText: "Target" }).click();
  await button(page, "Delete").click();
  await expect(sheet(page)).toContainText("Estimate after deleting · Conner owes Gabriel $15.00");
  await button(page, "Cancel").click();
  await expect(rowsOf(page)).toHaveCount(2);
  await rowsOf(page).filter({ hasText: "Target" }).click();
  await button(page, "Delete").click();
  await button(page, "Confirm deletion").click();
  await expect(notice(page)).toHaveText("Moved to deleted");
  await expect(names(page)).toHaveText(["CVS"]);

  await page.getByLabel("Status").selectOption("deleted");
  await expect(names(page)).toHaveText(["Target"]);
  await rowsOf(page).click();
  await button(page, "Restore").click();
  await expect(sheet(page)).toContainText("Estimate after restoring · Gabriel owes Conner $35.01");
  await button(page, "Confirm restore").click();
  await expect(page.locator("#results")).toHaveText("No deleted transactions");
  await button(page, "Home").click();
  await expect(page.locator(".wallet .big")).toHaveText("$35.01"); // the server agrees
  await expect(page.locator(".wallet")).toContainText("Gabriel owes Conner");
});

// --- List ---

test("shows 20 per page, newest first, and moves between pages", async ({ page, server }) => {
  await server.expenses(...Array.from({ length: 45 }, (_, i) => ({
    merchant: `Shop ${String(i + 1).padStart(2, "0")}`, at: new Date(Date.UTC(2026, 9, 1 + i, 17)).toISOString(),
  })));
  await openApp(page, server, { tab: "transactions" });
  const range = page.locator(".pages small");
  await expect(rowsOf(page)).toHaveCount(20);
  await expect(names(page).first()).toHaveText("Shop 45");
  await expect(range).toHaveText("1–20 of 45");
  await expect(button(page, "Newer")).toBeDisabled();
  await button(page, "Older").click();
  await expect(range).toHaveText("21–40 of 45");
  await button(page, "Older").click();
  await expect(range).toHaveText("41–45 of 45");
  await expect(names(page).last()).toHaveText("Shop 01");
  await expect(button(page, "Older")).toBeDisabled();
  await button(page, "Newer").click();
  await expect(range).toHaveText("21–40 of 45");
  await page.getByLabel("Search merchants").fill("shop 0"); // a new filter starts at the first page
  await expect(range).toHaveText("1–9 of 9");
});

test("filters by merchant, payer, day and status, and clears them", async ({ page, server }) => {
  await server.expenses(
    { merchant: "Trader Joe’s", paid_by: 1, at: "2026-07-01T03:59:59.000Z" }, // 30 June in New York
    { merchant: "trader joes", paid_by: 2, at: "2026-07-01T04:00:00.000Z" },
    { merchant: "Target", paid_by: 2, at: "2026-07-02T16:00:00.000Z" },
    { merchant: "Removed", at: "2026-07-02T17:00:00.000Z", deleted: true },
  );
  await openApp(page, server, { tab: "transactions" });
  const search = page.getByLabel("Search merchants");
  for (const text of ["trader joe's", "TRADER JOES", "joe’s"]) {
    await search.fill(text);
    await expect(names(page)).toHaveText(["Trader Joe's", "Trader Joe's"]);
  }
  await page.getByLabel("Paid by").selectOption({ label: "Conner" });
  await expect(rowsOf(page)).toHaveCount(1);
  await search.fill("nowhere");
  await expect(page.locator("#results")).toHaveText("No matching transactions");
  await button(page, "Clear filters").click();
  await expect(search).toHaveValue("");
  await expect(rowsOf(page)).toHaveCount(3);
  await page.getByLabel("From").fill("2026-07-01");
  await expect(rowsOf(page)).toHaveCount(2);
  await page.getByLabel("Through").fill("2026-07-01");
  await expect(rowsOf(page)).toHaveCount(1);
  await button(page, "Clear filters").click();

  let deletedRequests = 0;
  page.on("request", (request) => { if (request.url().includes("status=deleted")) deletedRequests++; });
  await button(page, "Refresh").click();
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  expect(deletedRequests).toBe(0); // only on request
  await page.getByLabel("Status").selectOption("deleted");
  await expect(names(page)).toHaveText(["Removed"]);
  expect(deletedRequests).toBe(1);
});

test("deleted records that cannot be loaded are not shown as none", async ({ page, server }) => {
  await server.expenses({ merchant: "Removed", deleted: true });
  await openApp(page, server, { tab: "transactions" });
  await page.route("**/transactions?status=deleted*", (route) => route.abort());
  await page.getByLabel("Status").selectOption("deleted");
  await expect(page.locator("#results")).toContainText("Could not load deleted records.");
  await page.unroute("**/transactions?status=deleted*");
  await page.locator("#results").getByRole("button", { name: "Try again" }).click();
  await expect(names(page)).toHaveText(["Removed"]);
});

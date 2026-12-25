import { button, expect, notice, openApp, sheet, test } from "./fixtures.ts";

// Fixed "now": Thursday, 24 December 2026, 1 p.m. in New York.
export const NOW = new Date("2026-12-24T18:00:00Z");
test.beforeEach(({ page }) => page.clock.setFixedTime(NOW));

test("an empty household shows zeros and clear messages, not invented data", async ({ page, server }) => {
  await openApp(page, server);
  await expect(page.locator(".wallet .big")).toHaveText("$0.00");
  await expect(page.locator(".wallet")).toContainText("All settled");
  await expect(page.locator(".last")).toHaveText("Last paymentNone yet");
  await expect(page.locator(".monthly .big")).toHaveText("$0.00");
  await expect(page.locator(".list")).toHaveText("No transactions yet");
  await button(page, "Transactions").click();
  await expect(page.locator("#results")).toHaveText("No transactions yet");
  await button(page, "Settlements").click();
  await expect(page.locator("#results")).toHaveText("No payments yet");
  await button(page, "Information").click();
  await expect(page.locator(".info .big")).toHaveText("$0.00");
  await expect(page.locator(".info")).toContainText("No transactions yet");
  await expect(button(page, "Earlier periods")).toBeDisabled();
});

test("Home shows the household's combined figures", async ({ page, server }) => {
  await server.expenses(
    { merchant: "Target", cents: 20000, paid_by: 1, at: "2026-12-01T05:00:00.000Z" }, // first instant of December
    { merchant: "CVS", cents: 10000, paid_by: 2, at: "2026-12-20T17:00:00.000Z" },
    { merchant: "CVS", cents: -1500, paid_by: 2, at: "2026-12-21T17:00:00.000Z" },
    { merchant: "November", cents: 7777, paid_by: 1, at: "2026-12-01T04:59:59.999Z" }, // still 30 November
    { merchant: "Deleted", cents: 5000, at: "2026-12-22T17:00:00.000Z", deleted: true },
    { merchant: "Oldest", cents: 100, at: "2026-10-01T17:00:00.000Z" },
  );
  await server.payments({ cents: 1000, at: "2026-12-05T17:00:00.000Z" }, { cents: 3000, at: "2026-12-10T17:00:00.000Z" });
  await openApp(page, server);
  await expect(page.locator(".monthly")).toContainText("December spending");
  await expect(page.locator(".monthly .big")).toHaveText("$285.00");
  const [balance] = (await server.sql(["SELECT 1"])) && [(await (await page.request.get(`${server.url}/balances`)).json()).data];
  const dollars = (balance.outstanding.amount_cents / 100).toFixed(2);
  await expect(page.locator(".wallet .big")).toHaveText(`$${dollars}`);
  await expect(page.locator(".wallet")).toContainText("Conner owes Gabriel");
  await expect(page.locator(".last")).toHaveText("Last payment · Dec 10Conner · $30.00");
  await expect(page.locator(".list .desc b")).toHaveText(["CVS", "CVS", "Target", "November", "Oldest"]);
  await expect(page.locator(".list .amt").first()).toHaveText("-$15.00");
  await button(page, /See all/).click();
  await expect(page).toHaveURL(/#transactions$/);
});

test("every page is loaded before any total appears, and repeated records count once", async ({ page, server }) => {
  await server.expenses(...Array.from({ length: 1005 }, (_, i) => ({
    cents: 100, at: new Date(Date.UTC(2026, 11, 2, 12, 0, i)).toISOString(),
  })));
  let pages = 0;
  let release = () => {};
  const held = new Promise<void>((done) => { release = done; });
  await page.route("**/transactions?*", async (route) => {
    pages++;
    if (!route.request().url().includes("cursor")) return route.continue();
    await held;
    // Repeats one record, as happens when something is added between two pages.
    const response = await route.fetch();
    const json = await response.json();
    json.data.transactions.push(json.data.transactions[0]);
    return route.fulfill({ response, json });
  });
  await server.signIn(page.context());
  await page.goto(server.url);
  await expect.poll(() => pages).toBe(2);
  await expect(page.locator("main")).toContainText("Loading…");
  expect(await page.locator("main").textContent()).not.toContain("$");
  release();
  await expect(page.locator(".monthly .big")).toHaveText("$1,005.00");
});

test("a failed load is not shown as an empty household", async ({ page, server }) => {
  await server.expenses({ merchant: "Exists" });
  await server.signIn(page.context());
  await page.route("**/balances", (route) => route.fulfill({ status: 503, json: { success: false, error: { code: "DATABASE_UNAVAILABLE" } } }));
  await page.goto(server.url);
  await expect(page.locator("main")).toContainText("Could not load your data.");
  expect(await page.locator("main").textContent()).not.toMatch(/\$|All settled|yet/);
  await page.unroute("**/balances");
  await button(page, "Try again").click();
  await expect(page.getByText("Exists")).toBeVisible();
});

test("a failed refresh keeps the figures and says that they may be old", async ({ page, server }) => {
  await server.expenses({ merchant: "Kept" });
  await openApp(page, server);
  await page.route("**/balances", (route) => route.abort());
  await button(page, "Refresh").click();
  await expect(page.locator(".banner")).toContainText("may be out of date");
  await expect(page.getByText("Kept")).toBeVisible();
  await page.unroute("**/balances");
  await button(page, "Refresh").click();
  await expect(page.locator(".banner")).toBeHidden();
});

test("an older, slower answer never replaces a newer one", async ({ page, server }) => {
  await openApp(page, server);
  let release = () => {};
  const held = new Promise<void>((done) => { release = done; });
  let first = true;
  await page.route("**/transactions?*", async (route) => {
    const response = await route.fetch(); // the first answer is taken now, while the list is empty
    if (first) { first = false; await held; }
    await route.fulfill({ response }).catch(() => {});
  });
  const returnToApp = () => page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); });
  await returnToApp();
  await expect.poll(() => first).toBe(false);
  await server.expenses({ merchant: "Newest" });
  await returnToApp();
  await expect(page.getByText("Newest")).toBeVisible();
  release();
  await page.waitForTimeout(400);
  await expect(page.getByText("Newest")).toBeVisible();
});

test("refreshing keeps an open form, its text, filters and typing position", async ({ page, server }) => {
  await server.expenses({ merchant: "CVS" }, { merchant: "Target" });
  await openApp(page, server, { tab: "transactions" });
  const search = page.getByLabel("Search merchants");
  await search.fill("cv");
  await server.expenses({ merchant: "CVS", cents: 4321 });
  const returnToApp = () => page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); });
  await returnToApp();
  await expect(page.locator("#results .row")).toHaveCount(2);
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("cv");
  await button(page, "Add").click();
  await sheet(page).locator("[name=amount]").fill("12.34");
  await returnToApp();
  await page.waitForTimeout(300);
  await expect(sheet(page).locator("[name=amount]")).toHaveValue("12.34");
  await expect(notice(page)).toBeEmpty();
});

test("merchant names are always shown as text", async ({ page, server }) => {
  const merchant = "<img src=x onerror=alert(1)><b>bold</b>";
  await server.expenses({ merchant });
  await openApp(page, server);
  await expect(page.locator(".list .desc b")).toHaveText(merchant);
  await page.locator(".list .row").click();
  await expect(sheet(page)).toContainText(merchant);
  await page.keyboard.press("Escape");
  await button(page, "Information").click();
  await expect(page.locator(".info .desc b")).toHaveText(merchant);
  expect(await page.locator("img").count()).toBe(0);
});

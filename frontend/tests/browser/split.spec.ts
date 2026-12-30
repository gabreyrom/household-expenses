import { button, expect, isCall, notice, openApp, type Page, type Server, sheet, test } from "./fixtures.ts";

const slider = (page: Page) => sheet(page).getByRole("slider");
const shares = (page: Page) => sheet(page).locator(".shares");
const open = (page: Page) => page.locator(".list .row").first().click();
const percentOf = async (server: Server) => (await server.rows("transactions"))[0].user_1_percent;

test("shows the split, previews every step, and saves only when asked", async ({ page, server }) => {
  await server.expenses({ cents: 8451, paid_by: 2 });
  await openApp(page, server);
  let sent = 0;
  page.on("request", (request) => { if (request.method() === "PUT") sent++; });
  await expect(page.locator(".list")).not.toContainText("%"); // no indicator in lists
  await open(page);
  await expect(shares(page)).toHaveText("Gabriel · 50%$42.26Conner · 50%$42.25");
  await expect(button(page, "Reset to 50/50")).toBeDisabled();
  await expect(button(page, "Save split")).toBeDisabled();
  for (let percent = 0; percent <= 100; percent += 5) {
    await slider(page).fill(String(percent));
    await expect(shares(page)).toContainText(`Gabriel · ${percent}%`);
    await expect(shares(page)).toContainText(`Conner · ${100 - percent}%`);
    const [a, b] = (await shares(page).locator("b").allTextContents()).map((text) => Math.round(Number(text.slice(1)) * 100));
    expect(a! + b!).toBe(8451);
  }
  await expect(shares(page)).toHaveText("Gabriel · 100%$84.51Conner · 0%$0.00");
  await button(page, "Close").click(); // without saving
  expect(sent).toBe(0);
  expect(await percentOf(server)).toBe(50);

  await open(page);
  await slider(page).fill("70");
  await expect(shares(page)).toHaveText("Gabriel · 70%$59.16Conner · 30%$25.35");
  await button(page, "Save split").click();
  await expect(notice(page)).toHaveText("Split updated");
  await expect(sheet(page)).toBeHidden();
  expect([sent, await percentOf(server)]).toEqual([1, 70]);
  await expect(page.locator(".wallet")).toContainText("Gabriel owes Conner");
  await expect(page.locator(".wallet .big")).toHaveText("$59.16");

  await open(page);
  await expect(slider(page)).toHaveValue("70");
  await button(page, "Reset to 50/50").click();
  await expect(slider(page)).toBeFocused();
  await expect(shares(page)).toHaveText("Gabriel · 50%$42.26Conner · 50%$42.25");
  expect(await percentOf(server)).toBe(70); // still needs saving
  await button(page, "Save split").click();
  await expect(sheet(page)).toBeHidden();
  expect(await percentOf(server)).toBe(50);
});

test("the slider works with a pointer, the keyboard and assistive technology", async ({ page, server }) => {
  await server.expenses({ cents: 10000 });
  await openApp(page, server);
  await open(page);
  await expect(slider(page)).toHaveAccessibleName("Gabriel's share");
  await expect(slider(page)).toHaveAttribute("aria-valuetext", "Gabriel · 50%, $50.00; Conner · 50%, $50.00");
  await expect(sheet(page).getByRole("heading", { name: "Split" })).toBeVisible();
  await slider(page).focus();
  for (const [key, value] of [["ArrowRight", "55"], ["ArrowLeft", "50"], ["End", "100"], ["Home", "0"], ["ArrowLeft", "0"], ["ArrowUp", "5"]] as const) {
    await page.keyboard.press(key);
    await expect(slider(page), key).toHaveValue(value);
  }
  await expect(slider(page)).toHaveAttribute("aria-valuetext", "Gabriel · 5%, $5.00; Conner · 95%, $95.00");

  // Dragging the thumb. Its centre travels between 14px from each end.
  const box = (await slider(page).boundingBox())!;
  const at = (percent: number) => box.x + 14 + (box.width - 28) * percent / 100;
  await page.mouse.move(at(5), box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(at(40), box.y + box.height / 2, { steps: 5 });
  await expect(shares(page)).toContainText("Gabriel · 40%"); // while still held
  await page.mouse.move(at(71), box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect(slider(page)).toHaveValue("70"); // steps of 5
  await expect(button(page, "Save split")).toBeEnabled();
});

test("refunds show negative shares, and the other person can change them too", async ({ page, server }) => {
  await server.expenses({ cents: -3525, percent: 0 });
  await openApp(page, server, { user: 2 });
  await open(page);
  await expect(shares(page)).toHaveText("Gabriel · 0%$0.00Conner · 100%-$35.25");
  await slider(page).fill("35");
  await expect(shares(page)).toHaveText("Gabriel · 35%-$12.34Conner · 65%-$22.91");
  await button(page, "Save split").click();
  await expect(notice(page)).toHaveText("Split updated");
  expect(await percentOf(server)).toBe(35);
});

test("a split can only be changed in the details of an active transaction", async ({ page, server }) => {
  await server.expenses({ merchant: "Gone", cents: 10000, percent: 70, deleted: true });
  await server.payments({});
  await openApp(page, server, { tab: "transactions" });
  await button(page, "Add").click();
  await expect(slider(page)).toHaveCount(0);
  await expect(sheet(page)).not.toContainText(/split|%/i);
  await button(page, "Close").click();

  await page.getByLabel("Status").selectOption("deleted");
  await open(page);
  await expect(shares(page)).toHaveText("Gabriel · 70%$70.00Conner · 30%$30.00");
  await expect(slider(page)).toHaveCount(0);
  await button(page, "Restore").click();
  await expect(sheet(page)).toContainText("Estimate after restoring · Conner owes Gabriel $20.00"); // a 30.00 share, minus the 10.00 already paid
  await button(page, "Confirm restore").click();
  await expect(notice(page)).toHaveText("Restored");
  expect(await percentOf(server)).toBe(70);

  await button(page, "Settlements").click();
  await page.locator("#results .row").click();
  await expect(sheet(page)).toContainText("Payment");
  await expect(slider(page)).toHaveCount(0);
});

test("after a lost answer, trying again repeats the same split", async ({ page, server }) => {
  await server.expenses({ cents: 10000 });
  await openApp(page, server);
  const bodies: unknown[] = [];
  await page.route("**/split", async (route) => {
    bodies.push(route.request().postDataJSON());
    if (bodies.length > 1) return route.continue();
    await route.fetch();
    return route.abort();
  });
  await open(page);
  await slider(page).fill("80");
  await button(page, "Save split").click();
  await expect(sheet(page).getByRole("alert")).toContainText("could not confirm");
  await expect(slider(page)).toBeDisabled();
  await button(page, "Try again").click();
  await expect(notice(page)).toHaveText("Split updated");
  expect(bodies).toEqual([{ user_1_percent: 80 }, { user_1_percent: 80 }]);
  expect(await percentOf(server)).toBe(80);
});

test("a transaction deleted meanwhile is explained", async ({ page, server }) => {
  await server.expenses({ cents: 10000 });
  await openApp(page, server);
  await open(page);
  await slider(page).fill("80");
  await server.sql(["UPDATE transactions SET deleted_at = 't', deleted_by = 2"]);
  const refused = page.waitForResponse((response) => isCall("PUT", new URL(response.url()).pathname)(response.request()));
  await button(page, "Save split").click();
  expect((await refused).status()).toBe(409);
  await expect(sheet(page).getByRole("alert")).toContainText("Restore this transaction");
  expect(await percentOf(server)).toBe(50);
});

import { button, expect, openApp, test } from "./fixtures.ts";

test.beforeEach(({ page }) => page.clock.setFixedTime(new Date("2026-12-24T18:00:00Z")));

test("months and weeks, selection and navigation use New York days", async ({ page, server }) => {
  await server.expenses(
    { merchant: "Target", cents: 10000, at: "2026-12-21T05:00:00.000Z" }, // Monday 21 December, 00:00
    { merchant: "Trader Joe’s", cents: 2500, at: "2026-12-21T04:59:59.000Z" }, // still Sunday the 20th
    { merchant: "trader joes", cents: 500, at: "2026-12-15T17:00:00.000Z", paid_by: 2 },
    { merchant: "CVS", cents: 700, at: "2026-12-01T04:00:00.000Z" }, // still November
    { merchant: "Deleted", cents: 99999, deleted: true },
    { merchant: "Old", cents: 1234, at: "2026-02-10T17:00:00.000Z" },
  );
  await server.payments({ cents: 5000 });
  await openApp(page, server, { tab: "information" });
  const total = page.locator(".info .big");
  await expect(total).toHaveText("$130.00");
  await expect(page.locator(".bars span")).toHaveText(["Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]);
  await expect(page.locator(".info .desc b")).toHaveText(["Target", "Trader Joe's"]); // spellings grouped
  await expect(page.locator(".info .amt")).toHaveText(["$100.00", "$30.00"]);

  await button(page, "November 2026: $7.00").click();
  await expect(total).toHaveText("$7.00");
  await expect(page.locator(".info .desc b")).toHaveText(["CVS"]);
  await button(page, "October 2026: $0.00").click();
  await expect(page.locator(".info")).toContainText("No transactions in this period");

  await expect(button(page, "Later periods")).toBeDisabled();
  await button(page, "Earlier periods").click();
  await expect(page.locator(".bars span")).toHaveText(["Jan", "Feb", "Mar", "Apr", "May", "Jun"]);
  await expect(button(page, "Earlier periods")).toBeDisabled();
  await button(page, "February 2026: $12.34").click();
  await expect(total).toHaveText("$12.34");
  await button(page, "Later periods").click();
  await expect(total).toHaveText("$130.00");

  await button(page, "Weekly").click();
  await expect(total).toHaveText("$100.00");
  await expect(page.locator(".info small").first()).toHaveText("Dec 21 – Dec 27, 2026");
  await expect(page.locator(".bars span").last()).toHaveText("12/21");
  await button(page, "Dec 14 – Dec 20, 2026: $30.00").click();
  await expect(total).toHaveText("$30.00");
});

test("negative periods hang below a zero line; positive ones stand on it", async ({ page, server }) => {
  await server.expenses(
    { merchant: "Target", cents: 30000, at: "2026-12-10T17:00:00.000Z" },
    { merchant: "CVS", cents: -5000, at: "2026-12-11T17:00:00.000Z" },
    { merchant: "Target", cents: -12000, at: "2026-11-10T17:00:00.000Z" },
  );
  await openApp(page, server, { tab: "information" });
  const box = async (name: string) => (await button(page, name).locator(".bar").boundingBox())!;
  const [december, november] = [await box("December 2026: $250.00"), await box("November 2026: -$120.00")];
  const zero = december.y + december.height;
  expect(november.y).toBeCloseTo(zero, 0);
  expect(november.height).toBeGreaterThan(20);
  expect(december.height / november.height).toBeCloseTo(250 / 120, 1);
  const line = await page.locator(".plot").first().evaluate((plot) => {
    const style = getComputedStyle(plot, "::after");
    return { height: style.height, y: plot.getBoundingClientRect().bottom - parseFloat(style.bottom) };
  });
  expect(line.height).toBe("1px");
  expect(Math.abs(line.y - zero)).toBeLessThanOrEqual(1);

  // Merchants: CVS is negative this month, so its bar goes left of zero.
  const [target, cvs] = [0, 1].map((i) => page.locator(".track div").nth(i));
  const [targetBox, cvsBox] = [(await target!.boundingBox())!, (await cvs!.boundingBox())!];
  expect(cvsBox.x + cvsBox.width).toBeCloseTo(targetBox.x, 0);
  await expect(page.locator(".info .amt")).toHaveText(["$300.00", "-$50.00"]);
  await button(page, "November 2026: -$120.00").click();
  await expect(page.locator(".info .big")).toHaveText("-$120.00");
});

test("without negative periods, bars look exactly like the approved chart", async ({ page, server }) => {
  await server.expenses({ cents: 30000 });
  await openApp(page, server, { tab: "information" });
  await expect(page.locator(".plot")).toHaveCount(0);
  await expect(page.locator(".chosen .bar")).toHaveCSS("height", "147px");
});

test("works with the keyboard and keeps the focus", async ({ page, server }, info) => {
  test.skip(info.project.name === "iphone", "Safari only tabs to buttons when its user turns that on");
  await server.expenses({ cents: 100 });
  await openApp(page, server, { tab: "information" });
  await button(page, "Weekly").focus();
  await page.keyboard.press("Enter");
  await expect(button(page, "Weekly")).toHaveAttribute("aria-pressed", "true");
  await expect(button(page, "Weekly")).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Space");
  await expect(page.locator(".bars button").first()).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".bars button").first()).toHaveCSS("outline-style", "solid");
});

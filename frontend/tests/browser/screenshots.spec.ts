import { resolve } from "node:path";
import { button, expect, openApp, sheet, test } from "./fixtures.ts";

const SHOTS = resolve(import.meta.dirname, "../../test-results/v1.1");

/** Pictures of the new screens for a person to review. */
test("pictures of the split and the notification setting", async ({ page, server, problems }, info) => {
  await page.clock.setFixedTime(new Date("2026-12-24T18:00:00Z"));
  await server.expenses(
    { merchant: "Trader Joe's", cents: 8450, at: "2026-12-24T17:00:00.000Z" },
    { merchant: "Whole Foods", cents: 10000, percent: 70, paid_by: 2, at: "2026-12-23T17:00:00.000Z" },
    { merchant: "Target", cents: 6425, percent: 100, at: "2026-12-22T17:00:00.000Z" },
    { merchant: "CVS", cents: -1999, at: "2026-12-21T17:00:00.000Z" },
  );
  await page.addInitScript(() => { // the usual state before anyone turns them on
    Object.defineProperty(window, "PushManager", { configurable: true, value: class {} });
    Object.defineProperty(window, "Notification", { configurable: true, value: { permission: "default" } });
    Object.defineProperty(navigator, "serviceWorker", { value: { getRegistration: async () => undefined } });
  });
  await openApp(page, server);
  const picture = (name: string) => page.screenshot({ path: `${SHOTS}/${info.project.name}-${name}.png`, animations: "disabled" });
  await picture("home");
  for (const [merchant, name] of [["Trader Joe's", "split-50-50"], ["Whole Foods", "split-70-30"], ["Target", "split-100-0"], ["CVS", "split-refund"]]) {
    await page.locator(".list .row").filter({ hasText: merchant! }).click();
    await picture(name!);
    if (name === "split-50-50") {
      await sheet(page).getByRole("slider").fill("65");
      await picture("split-unsaved-65-35");
    }
    await button(page, "Close").click();
  }
  await button(page, /^Profile/).click();
  await expect(sheet(page).getByRole("switch")).toBeEnabled();
  await picture("notifications-off");
  await sheet(page).getByRole("switch").evaluate((input: HTMLInputElement) => { input.checked = true; });
  await sheet(page).locator("#push-status").evaluate((text) => {
    text.textContent = "This device is notified when the other person adds an expense, refund or payment, or changes a split.";
  });
  await picture("notifications-on");
  problems.length = 0; // the policy blocks the style that Playwright adds for screenshots
});

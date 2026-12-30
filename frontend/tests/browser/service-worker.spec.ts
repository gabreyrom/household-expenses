import { button, expect, openApp, sheet, test } from "./fixtures.ts";

// Only Chromium lets a test deliver a push message without a push service.
test("the real service worker starts under the security policy, shows a message, and stores nothing", async ({ page, server }) => {
  const context = page.context();
  await context.grantPermissions(["notifications"], { origin: server.url });
  await page.addInitScript(() => { // everything is real except contacting Google
    PushManager.prototype.subscribe = async () => { throw new DOMException("No push service in tests", "AbortError"); };
  });
  await openApp(page, server);
  const toggle = sheet(page).getByRole("switch", { name: "Notifications" });
  const client = await context.newCDPSession(page);
  const registered = new Promise<string>((done) => client.on("ServiceWorker.workerRegistrationUpdated", ({ registrations }) => {
    if (registrations[0]) done(registrations[0].registrationId);
  }));
  await client.send("ServiceWorker.enable");
  await button(page, /^Profile/).click();
  await toggle.click();
  await expect(sheet(page).locator("#push-status")).toHaveText("Notifications could not be changed. Try again.");
  await expect(toggle).not.toBeChecked();

  const body = "Conner added $84.50 at Trader Joe's.\nYour share is $42.25.";
  await client.send("ServiceWorker.deliverPushMessage", {
    origin: server.url, registrationId: await registered, data: JSON.stringify({ title: "DuoExpenses", body, tag: "a" }),
  });
  const shown = () => page.evaluate(async () =>
    (await (await navigator.serviceWorker.ready).getNotifications()).map(({ title, body }) => [title, body]));
  await expect.poll(shown).toEqual([["DuoExpenses", body]]);
  await page.reload(); // now controlled by the service worker
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
  expect(await page.evaluate(() => caches.keys())).toEqual([]);
});

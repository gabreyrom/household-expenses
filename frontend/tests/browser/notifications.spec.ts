import type { BrowserContext } from "@playwright/test";
import { createECDH, randomBytes } from "node:crypto";
import { button, expect, notice, openApp, type Page, sheet, test } from "./fixtures.ts";

const toggle = (page: Page) => sheet(page).getByRole("switch", { name: "Notifications" });
const status = (page: Page) => sheet(page).locator("#push-status");
const openProfile = (page: Page) => button(page, /^Profile/).click();

/**
 * Replaces the browser's push functions, because a real subscription would
 * contact Google or Apple. It is kept across reloads, as in a real browser.
 */
async function fakePush(context: BrowserContext, { answer = "granted", permission = "default" } = {}) {
  const curve = createECDH("prime256v1");
  curve.generateKeys();
  const keys = { p256dh: curve.getPublicKey("base64url"), auth: randomBytes(16).toString("base64url") };
  await context.addInitScript(({ answer, permission, keys }) => {
    const store = localStorage;
    store.permission ??= permission;
    const current = () => (store.endpoint && store.permission === "granted" ? {
      endpoint: store.endpoint,
      toJSON: () => ({ endpoint: store.endpoint, expirationTime: null, keys }),
      unsubscribe: async () => { delete store.endpoint; return true; },
    } : null);
    const registration = { pushManager: {
      getSubscription: async () => current(),
      subscribe: async (options: { userVisibleOnly: boolean; applicationServerKey: Uint8Array }) => {
        if (!options.userVisibleOnly || options.applicationServerKey.length !== 65) throw new Error("Bad options");
        store.endpoint = `https://web.push.apple.com/${crypto.randomUUID()}`;
        return current();
      },
    } };
    const define = (target: object, name: string, value: unknown) =>
      Object.defineProperty(target, name, { configurable: true, value });
    define(window, "PushManager", class {});
    define(window, "Notification", class {
      static get permission() { return store.permission; }
      static async requestPermission() {
        store.gesture = String(navigator.userActivation?.isActive ?? true);
        return (store.permission = answer);
      }
    });
    define(navigator, "serviceWorker", {
      getRegistration: async () => (store.registered ? registration : undefined),
      register: async (url: unknown) => { store.registered = String(url); return registration; },
      ready: Promise.resolve(registration),
    });
  }, { answer, permission, keys });
}
const stored = (page: Page, name: string) => page.evaluate((name) => localStorage.getItem(name), name);

test("notifications are off until someone turns them on, on this device only", async ({ page, server }) => {
  await fakePush(page.context());
  const calls: string[] = [];
  page.on("request", (request) => calls.push(new URL(request.url()).pathname));
  await openApp(page, server);
  expect(calls.filter((path) => path.startsWith("/push") || path === "/sw.js")).toEqual([]);
  expect(await stored(page, "permission")).toBe("default"); // never asked by itself

  await openProfile(page);
  await expect(toggle(page)).toBeEnabled();
  await expect(toggle(page)).not.toBeChecked();
  await expect(status(page)).toHaveText("Off on this device.");
  expect(await server.rows("push_subscriptions")).toEqual([]);

  await toggle(page).check();
  await expect(status(page)).toContainText("This device is notified");
  await expect(toggle(page)).toBeChecked();
  expect(await stored(page, "gesture")).toBe("true");
  expect(await stored(page, "registered")).toBe("/sw.js");
  const [row] = await server.rows("push_subscriptions");
  expect(row).toMatchObject({ user_id: 1, endpoint: await stored(page, "endpoint") });

  await page.reload();
  await openProfile(page);
  await expect(toggle(page)).toBeChecked();
  await toggle(page).uncheck();
  await expect(status(page)).toHaveText("Off on this device.");
  expect(await server.rows("push_subscriptions")).toEqual([]);
  expect(await stored(page, "endpoint")).toBeNull();
});

test("the other person's change reaches this device through the real Worker", async ({ page, server, browser }) => {
  await fakePush(page.context());
  await openApp(page, server);
  await openProfile(page);
  await toggle(page).check();
  await expect(toggle(page)).toBeChecked();
  const endpoint = await stored(page, "endpoint");
  await button(page, "Close").click();
  await server.pushes();

  const add = async (page: Page) => {
    await button(page, "Add").click();
    await sheet(page).locator("[name=merchant]").selectOption("Target");
    await sheet(page).locator("[name=amount]").fill("10");
    await button(page, "Save expense").click();
    await expect(notice(page)).toHaveText("Expense added");
  };
  await add(page);
  expect(await server.pushes()).toEqual([]); // nobody is told about their own change
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const other = await context.newPage();
  await openApp(other, server, { user: 2 });
  await add(other);
  await expect.poll(() => server.pushes()).toEqual([endpoint]);
  await context.close();
});

test("a refused permission is explained and changes nothing", async ({ page, server }) => {
  await fakePush(page.context(), { answer: "denied" });
  await openApp(page, server);
  await openProfile(page);
  await toggle(page).click();
  await expect(status(page)).toContainText("Blocked.");
  await expect(toggle(page)).not.toBeChecked();
  await expect(toggle(page)).toBeDisabled();
  expect(await server.rows("push_subscriptions")).toEqual([]);
});

test("a permission withdrawn later removes the subscription at the next start", async ({ page, server }) => {
  await fakePush(page.context());
  await openApp(page, server);
  await openProfile(page);
  await toggle(page).check();
  await expect(toggle(page)).toBeChecked();
  await page.evaluate(() => { localStorage.permission = "denied"; });
  await page.reload();
  await expect.poll(() => server.rows("push_subscriptions")).toEqual([]);
  await openProfile(page);
  await expect(status(page)).toContainText("Blocked.");
});

test("signing out, or another person signing in, ends notifications for the first person", async ({ page, server, context }) => {
  await fakePush(context);
  await openApp(page, server);
  const enable = async () => {
    await openProfile(page);
    await expect(toggle(page)).toBeEnabled();
    await toggle(page).check();
    await expect(toggle(page)).toBeChecked();
  };
  await enable();
  await button(page, "Sign out").click();
  await expect(button(page, "Sign in")).toBeVisible();
  expect(await server.rows("push_subscriptions")).toEqual([]);
  await expect.poll(() => stored(page, "endpoint")).toBeNull();

  await openApp(page, server);
  await page.reload();
  await enable();
  await server.signIn(context, 2); // without signing out first
  await page.reload();
  await expect(page.locator(".avatar")).toHaveText("C");
  await expect.poll(() => server.rows("push_subscriptions")).toEqual([]);
  await openProfile(page);
  await expect(toggle(page)).not.toBeChecked();
});

test("problems while switching are explained, and the switch shows the truth", async ({ page, server }) => {
  await fakePush(page.context());
  await openApp(page, server);
  await openProfile(page);
  await expect(toggle(page)).toBeEnabled();
  await page.route("**/push/subscriptions", (route) => route.abort());
  await toggle(page).click();
  await expect(status(page)).toContainText("No connection");
  await expect(toggle(page)).not.toBeChecked();
  expect(await stored(page, "endpoint")).toBeNull();
  await page.unroute("**/push/subscriptions");
  await toggle(page).click();
  await expect(toggle(page)).toBeChecked();
  // The browser alone can stop notifications, even if the server cannot be told.
  await page.route("**/push/subscriptions", (route) => route.abort());
  await toggle(page).click();
  await expect(status(page)).toHaveText("Off on this device.");
  expect(await stored(page, "endpoint")).toBeNull();
});

test("a browser without push says so, and an iPhone tab explains the Home Screen", async ({ page, server }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, "PushManager");
    Object.defineProperty(navigator, "standalone", { value: location.search === "?iphone" ? false : undefined });
  });
  await openApp(page, server);
  await openProfile(page);
  await expect(status(page)).toHaveText("This browser does not support notifications.");
  await expect(toggle(page)).toBeDisabled();
  await page.goto(`${server.url}/?iphone`);
  await openProfile(page);
  await expect(status(page)).toContainText("add DuoExpenses to your Home Screen");
});

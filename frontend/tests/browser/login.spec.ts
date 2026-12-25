import { button, expect, field, isCall, notice, openApp, PASSWORD, sheet, test, USERNAME } from "./fixtures.ts";

const fill = async (page: any, username = USERNAME, password = PASSWORD) => {
  await page.getByLabel("Username").fill(username);
  await page.getByLabel("Password", { exact: true }).fill(password);
};

test("signs in, asks for no finances before that, and leaves nothing in storage or the address", async ({ page, server, context }) => {
  await server.expenses({ cents: 12345, at: new Date().toISOString() });
  const calls: string[] = [];
  page.on("request", (request) => calls.push(`${request.method()} ${new URL(request.url()).pathname}`));
  await page.goto(server.url);
  await expect(button(page, "Sign in")).toBeVisible();
  await expect(page.getByRole("navigation")).toHaveCount(0);
  expect(calls.filter((call) => /transactions|settlements|balances|users/.test(call))).toEqual([]);

  const sent = page.waitForRequest(isCall("POST", "/auth/login"));
  await fill(page);
  await button(page, "Sign in").click();
  expect((await sent).postData()).not.toContain(PASSWORD);
  await expect(page.locator(".monthly .big")).toHaveText("$123.45");
  await expect(page.locator(".avatar")).toHaveText("G");
  expect(calls.indexOf("GET /balances")).toBeGreaterThan(calls.indexOf("POST /auth/login"));

  const cookies = await context.cookies();
  expect(cookies).toHaveLength(1);
  expect(cookies[0]).toMatchObject({ name: "__Host-session", httpOnly: true, secure: true, sameSite: "Strict", path: "/" });
  expect(await page.evaluate(async () => [
    localStorage.length, sessionStorage.length, (await indexedDB.databases()).length, document.cookie, (await caches.keys()).length,
  ])).toEqual([0, 0, 0, "", 0]);
  expect(new URL(page.url()).search).toBe("");
});

test("supports password managers and the visibility button", async ({ page, server }) => {
  await page.goto(server.url);
  await expect(page.getByLabel("Username")).toHaveAttribute("autocomplete", "username");
  const password = page.getByLabel("Password", { exact: true });
  await expect(password).toHaveAttribute("autocomplete", "current-password");
  await password.fill("visible?");
  await button(page, "Show password").click();
  await expect(password).toHaveAttribute("type", "text");
  await button(page, "Show password").click();
  await expect(password).toHaveAttribute("type", "password");
  await expect(password).toHaveValue("visible?");
});

test("explains failures and keeps the username", async ({ page, server }) => {
  await page.goto(server.url);
  await fill(page, USERNAME, "synthetic wrong password");
  await button(page, "Sign in").click();
  await expect(page.getByRole("alert")).toContainText("Login failed");
  await expect(page.getByLabel("Username")).toHaveValue(USERNAME);
  await expect(page.getByLabel("Password", { exact: true })).toHaveValue("");

  await page.route("**/auth/login/start", (route) => route.abort());
  await fill(page);
  await button(page, "Sign in").click();
  await expect(page.getByRole("alert")).toContainText("No connection");
  await page.unroute("**/auth/login/start");
  await button(page, "Sign in").click(); // the typed password was kept
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
});

test("the profile shows who is signed in, and signing out clears everything", async ({ page, server }) => {
  await server.expenses({ merchant: "Private Shop" });
  await openApp(page, server, { user: 2 });
  await expect(page.locator(".avatar")).toHaveText("C");
  await button(page, "Profile: Conner").click();
  await expect(sheet(page)).toContainText("Signed in as Conner");

  await page.route("**/auth/logout", (route) => route.abort());
  await button(page, "Sign out").click();
  await expect(sheet(page).getByRole("alert")).toContainText("still signed in");
  await page.unroute("**/auth/logout");
  await button(page, "Sign out").click();
  await expect(button(page, "Sign in")).toBeVisible();
  expect(await page.content()).not.toMatch(/Private Shop|Conner|\$/);
  expect(await server.rows("sessions")).toEqual([]);
  await page.goBack().catch(() => {});
  await page.goto(`${server.url}/#transactions`);
  await expect(button(page, "Sign in")).toBeVisible();
});

test("an expired session clears the page, an open form and its text", async ({ page, server }) => {
  await server.expenses({ merchant: "Private Shop" });
  await openApp(page, server);
  await button(page, "Add").click();
  await field(page, "merchant").selectOption("Target");
  await field(page, "amount").fill("98.76");
  await server.sql(["DELETE FROM sessions"]);
  await button(page, "Save expense").click();
  await expect(button(page, "Sign in")).toBeVisible();
  await expect(sheet(page)).toBeHidden();
  await expect(notice(page)).toBeEmpty();
  expect(await page.content()).not.toMatch(/Private Shop|98\.76|Gabriel/);
  expect(await server.rows("transactions")).toHaveLength(1);
});

test("returning to the app checks the session first, then refreshes", async ({ page, server }) => {
  await openApp(page, server);
  const calls: string[] = [];
  page.on("request", (request) => calls.push(new URL(request.url()).pathname));
  await server.expenses({ merchant: "Added Elsewhere" });
  const comeBack = () => page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); });
  await comeBack();
  await expect(page.getByText("Added Elsewhere")).toBeVisible();
  expect(calls[0]).toBe("/auth/me");
  await server.sql(["DELETE FROM sessions"]);
  await comeBack();
  await expect(button(page, "Sign in")).toBeVisible();
  expect(await page.content()).not.toContain("Added Elsewhere");
});

test("if the other person signs in on another tab, this tab changes too", async ({ page, server, context }) => {
  await openApp(page, server);
  await server.signIn(context, 2);
  await page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); });
  await expect(page.locator(".avatar")).toHaveText("C");
});

test("a late answer cannot bring data back after signing out", async ({ page, server }) => {
  await server.expenses({ merchant: "Private Shop" });
  await openApp(page, server);
  let release = () => {};
  const held = new Promise<void>((done) => { release = done; });
  await page.route("**/balances", async (route) => { await held; await route.continue().catch(() => {}); });
  await button(page, "Refresh").click();
  await button(page, "Profile: Gabriel").click();
  await button(page, "Sign out").click();
  await expect(button(page, "Sign in")).toBeVisible();
  release();
  await page.waitForTimeout(400);
  expect(await page.content()).not.toContain("Private Shop");
});

test("without a connection at startup, it offers to try again", async ({ page, server }) => {
  await server.signIn(page.context());
  await page.route("**/auth/me", (route) => route.abort());
  await page.goto(server.url);
  await expect(page.locator("main")).toContainText("No connection");
  await page.unroute("**/auth/me");
  await button(page, "Try again").click();
  await expect(page.getByRole("heading", { name: "Home" })).toBeVisible();
});

test("only the built frontend is public, with the approved headers", async ({ server }) => {
  const get = (path: string) => server.request.get(server.url + path, { maxRedirects: 0 });
  const index = await get("/");
  expect(index.status()).toBe(200);
  const headers = index.headers();
  expect(headers["content-security-policy"]).toContain("default-src 'none'; script-src 'self'; style-src 'self'");
  expect(headers["x-frame-options"]).toBe("DENY");
  expect(headers["x-content-type-options"]).toBe("nosniff");
  const html = await index.text();
  expect(html).not.toMatch(/<style|style=|onclick|Gabriel|Conner|\$\d/);
  const script = await get(html.match(/src="(\/assets\/[^"]+\.js)"/)![1]!);
  expect(script.headers()["cache-control"]).toContain("immutable");
  expect(await script.text()).not.toMatch(/Gabriel|Conner|Sample data|Reset preview|sourceMappingURL/);
  for (const path of [
    "/_headers", "/src/main.ts", "/package.json", "/docs/design/DuoExpenses.html", "/DuoExpenses.html", "/wrangler.jsonc",
    "/database/schema.sql", "/.dev.vars", "/../backend/.dev.vars", "/tests/browser/fixtures.ts", "/transactions", "/balances",
  ]) expect((await get(path)).status(), path).toBe(401);
});

import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { button, expect, openApp, type Page, type Server, sheet, test } from "./fixtures.ts";

const PROTOTYPE = pathToFileURL(resolve(import.meta.dirname, "../../../docs/design/DuoExpenses.html")).href;
const SHOTS = resolve(import.meta.dirname, "../../test-results/visual");
const NOW = new Date("2026-12-24T18:00:00Z");
const TABS = ["Home", "Transactions", "Information", "Settlements"] as const;
const WIDTHS = [375, 390, 430, 768, 1440];
const heightOf = (width: number) => (width < 700 ? 844 : 900);
mkdirSync(SHOTS, { recursive: true });

/** Opens the untouched prototype and gives the application the same sample records. */
async function openPrototype(page: Page, server: Server) {
  const prototype = await page.context().newPage();
  await prototype.clock.setFixedTime(NOW);
  await prototype.goto(PROTOTYPE);
  // Its scripts keep the records in top-level variables.
  const { tx, pay } = await prototype.evaluate(() => (0, eval)(`
    shops[0] = "Trader Joe's"; // the approved canonical spelling
    for (const t of tx) if (t.m.startsWith("Trader")) t.m = shops[0];
    render(); ({ tx, pay })`)) as Record<"tx" | "pay", { id: number; m: string; a: number; u: number; d: string }[]>;
  // The ID becomes milliseconds, so records of the same day keep their order.
  const at = (item: { id: number; d: string }) => new Date(Date.parse(`${item.d}T17:00:00.000Z`) + item.id).toISOString();
  await server.expenses(...tx.map((t) => ({ merchant: t.m, cents: t.a, paid_by: t.u + 1, at: at(t) })));
  await server.payments(...pay.map((p) => ({
    cents: p.a, from: p.u + 1, method: p.m.toLowerCase().replace(" ", "_"), at: at(p),
  })));
  return prototype;
}

/** Removes only the approved differences: refresh control, profile initial, footer text and the split. */
const ignoreApproved = (page: Page) => page.evaluate(() => {
  document.querySelector<HTMLElement>(".refresh")?.style.setProperty("display", "none");
  document.querySelector("dialog .split")?.remove();
  document.querySelector(".avatar")!.textContent = "";
  document.querySelector("footer")!.textContent = "";
  (document.activeElement as HTMLElement | null)?.blur();
});

async function differentPixels(page: Page, a: Buffer, b: Buffer) {
  return page.evaluate(async (images) => {
    const [first, second] = await Promise.all(images.map(async (base64) => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const context = Object.assign(document.createElement("canvas"), { width: image.width, height: image.height }).getContext("2d")!;
      context.drawImage(image, 0, 0);
      return context.getImageData(0, 0, image.width, image.height);
    }));
    if (first!.width !== second!.width || first!.height !== second!.height) {
      return `sizes ${first!.width}x${first!.height} and ${second!.width}x${second!.height}`;
    }
    let count = 0;
    for (let i = 0; i < first!.data.length; i += 4) {
      if ([0, 1, 2].some((c) => Math.abs(first!.data[i + c]! - second!.data[i + c]!) > 8)) count++;
    }
    return count;
  }, [a, b].map((image) => image.toString("base64")));
}

for (const width of WIDTHS) {
  test(`every section matches the approved prototype at ${width}px`, async ({ page, server, problems }, info) => {
    await page.clock.setFixedTime(NOW);
    const prototype = await openPrototype(page, server);
    for (const each of [page, prototype]) await each.setViewportSize({ width, height: heightOf(width) });
    await openApp(page, server);
    const canvas = await page.context().newPage(); // no content policy here, unlike in the application
    const results: Record<string, number | string> = {};
    const compare = async (name: string) => {
      const shots: Buffer[] = [];
      for (const [each, source] of [[prototype, "prototype"], [page, "app"]] as const) {
        await each.bringToFront();
        await ignoreApproved(each);
        // The design dims a button under the pointer, even just after a sheet covers it.
        await each.mouse.move(0, 0);
        await expect.poll(() => each.evaluate(() =>
          [...document.querySelectorAll("button")].every((b) => !b.matches(":hover") && b.getAnimations().length === 0))).toBe(true);
        shots.push(await each.screenshot({
          fullPage: true, animations: "disabled", scale: "css",
          path: `${SHOTS}/${info.project.name}-${width}-${name}-${source}.png`,
        }));
      }
      results[name] = await differentPixels(canvas, shots[0]!, shots[1]!);
    };
    for (const tab of TABS) {
      for (const each of [prototype, page]) await each.locator("nav").getByRole("button", { name: tab }).click();
      await expect(page.locator("h1")).toHaveText(tab);
      await compare(tab);
      if (tab === "Information") {
        for (const each of [prototype, page]) {
          await each.getByRole("button", { name: "Weekly" }).click();
          await each.locator(".bars button").nth(2).click();
        }
        await compare("Information-weekly");
      }
      if (tab === "Transactions" || tab === "Settlements") {
        for (const each of [prototype, page]) await each.locator("#results .row").first().click();
        await compare(`${tab}-detail`);
        for (const each of [prototype, page]) await each.getByRole("button", { name: "Close" }).click();
      }
    }
    expect(results).toEqual(Object.fromEntries(Object.keys(results).map((name) => [name, 0])));
    problems.length = 0; // the policy blocks the style that Playwright adds for screenshots
  });
}

/** Visible controls whose touch area, including the invisible part, is smaller than 44px. */
const smallTargets = (page: Page, iPhone: boolean) => page.evaluate((iPhone) => {
  const dialog = document.querySelector("dialog[open]");
  const small: string[] = [];
  for (const element of (dialog ?? document).querySelectorAll<HTMLElement>("button, select, input:not([type=checkbox]), .check")) {
    if (!element.checkVisibility() || element.matches(":disabled")) continue;
    element.scrollIntoView({ block: "center", behavior: "instant" });
    const box = element.getBoundingClientRect();
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    // The approved design has fields 38px high on computers (iPhones get more, see
    // additions.css), and six bars side by side leave each one 40px wide on a phone.
    if (element.matches("input, select") && box.height >= 38 && !iPhone) continue;
    if (element.matches(".bars button") && box.width >= 32 && box.height >= 44) continue;
    /** How far the touch area reaches from the centre in one direction. */
    const reach = (dx: number, dy: number) => {
      let distance = 0;
      for (; distance < 44; distance++) {
        const hit = document.elementFromPoint(x + dx * (distance + 0.5), y + dy * (distance + 0.5));
        if (!hit || !(element.contains(hit) || (hit instanceof HTMLLabelElement && hit.control === element))) break;
      }
      return distance;
    };
    const hits = reach(0, -1) + reach(0, 1) >= 43 && reach(-1, 0) + reach(1, 0) >= 43; // 44, minus rounding
    if (!hits) small.push(`${element.textContent || element.getAttribute("aria-label") || element.getAttribute("name")} ${box.width}x${box.height}`);
  }
  return small;
}, iPhone);

/** Applies the stylesheet's iPhone-only rules, which WebKit ignores on a computer. */
const actAsIPhone = (page: Page) => page.evaluate(() => {
  for (const sheet of document.styleSheets) {
    for (const rule of [...sheet.cssRules]) {
      if (!(rule instanceof CSSSupportsRule) || !rule.conditionText.includes("touch-callout")) continue;
      for (const inner of rule.cssRules) sheet.insertRule(inner.cssText, sheet.cssRules.length);
      return true;
    }
  }
  return false;
});

for (const width of [320, ...WIDTHS]) {
  test(`fits and is easy to touch at ${width}px, with long names and large amounts`, async ({ page, server, problems }, info) => {
    await page.clock.setFixedTime(NOW);
    await page.setViewportSize({ width, height: heightOf(width) });
    await server.expenses(
      { merchant: "W".repeat(100), cents: 1234567890, at: "2026-12-20T17:00:00.000Z" },
      { merchant: "CVS", cents: -987654321, paid_by: 2, at: "2026-11-20T17:00:00.000Z" }, { merchant: "Target" },
    );
    await server.payments({ cents: 123456789, method: "bank_transfer" });
    await server.signIn(page.context());
    const check = async (name: string) => {
      await page.screenshot({ path: `${SHOTS}/${info.project.name}-${width}-stress-${name}.png`, scale: "css", animations: "disabled" });
      const overflow = await page.evaluate(() => {
        const dialog = document.querySelector("dialog[open]");
        return [document.documentElement.scrollWidth - innerWidth, dialog ? dialog.scrollWidth - dialog.clientWidth : 0];
      });
      expect.soft(overflow, name).toEqual([0, 0]);
      expect.soft(await smallTargets(page, info.project.name === "iphone"), name).toEqual([]);
    };
    await page.goto(server.url);
    if (info.project.name === "iphone") expect(await actAsIPhone(page)).toBe(true);
    for (const tab of TABS) {
      await page.locator("nav").getByRole("button", { name: tab }).click();
      await expect(page.locator("h1")).toHaveText(tab);
      await expect(page.locator("main")).toHaveAttribute("aria-busy", "false");
      await check(tab);
    }
    const close = () => button(page, "Close").click();
    await button(page, "Settle up").click();
    await check("payment");
    await sheet(page).locator("[name=amount]").fill("99999999");
    await button(page, "Review payment").click();
    await expect(button(page, "Confirm payment")).toBeVisible();
    await check("payment-confirm");
    await close();
    await button(page, "Home").click();
    await button(page, "Add").click();
    await sheet(page).locator("[name=merchant]").selectOption("Other");
    await check("expense");
    await close();
    await page.locator(".list .row").first().click();
    await check("detail");
    await close();
    await button(page, /^Profile/).click();
    await check("profile");
    await button(page, "Sign out").click();
    await expect(button(page, "Sign in")).toBeVisible();
    await check("login");
    problems.length = 0; // as above
  });
}

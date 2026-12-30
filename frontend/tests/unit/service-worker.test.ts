import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const code = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");

/** Runs the real file with a synthetic browser around it. */
function start(windows: { focus(): void }[] = []) {
  const listeners: Record<string, (event: any) => void> = {};
  const shown: [string, any][] = [];
  const opened: string[] = [];
  runInNewContext(code, {
    addEventListener: (name: string, listener: () => void) => { listeners[name] = listener; },
    skipWaiting() {},
    registration: { showNotification: async (title: string, options: object) => { shown.push([title, options]); } },
    clients: { matchAll: async () => windows, openWindow: async (url: string) => { opened.push(url); } },
  });
  const fire = async (name: string, event: object) => {
    const work: Promise<unknown>[] = [];
    listeners[name]!({ ...event, waitUntil: (promise: Promise<unknown>) => work.push(promise) });
    await Promise.all(work);
  };
  return { listeners, shown, opened, fire };
}

test("it never handles requests or stores anything", () => {
  assert.deepEqual(Object.keys(start().listeners).sort(), ["install", "notificationclick", "push"]);
  assert.doesNotMatch(code, /caches|indexedDB|fetch\(|importScripts/);
});

test("every push shows a notification, even an unreadable one", async () => {
  const { shown, fire } = start();
  await fire("push", { data: { json: () => ({ title: "DuoExpenses", body: "Added $5.00", tag: "a" }) } });
  await fire("push", { data: null });
  await fire("push", { data: { json: () => { throw new SyntaxError(); } } });
  await fire("push", { data: { json: () => null } });
  const fallback = "Open the app to see what changed.";
  assert.deepEqual(shown.map(([title, { body, tag }]) => [title, body, tag]), [
    ["DuoExpenses", "Added $5.00", "a"], ...Array(3).fill(["DuoExpenses", fallback, undefined]),
  ]);
});

test("a tap shows the open application, or opens it", async () => {
  let focused = 0;
  let closed = 0;
  const event = { notification: { close: () => { closed++; } } };
  const running = start([{ focus: () => { focused++; } }]);
  await running.fire("notificationclick", event);
  assert.deepEqual([focused, running.opened], [1, []]);
  const stopped = start();
  await stopped.fire("notificationclick", event);
  assert.deepEqual([stopped.opened, closed], [["/"], 2]);
});

test("the manifest describes an installable app with icons that exist", () => {
  const read = (name: string) => readFileSync(new URL(`../../public/${name}`, import.meta.url));
  const manifest = JSON.parse(read("manifest.webmanifest").toString());
  assert.deepEqual([manifest.display, manifest.start_url, manifest.scope, manifest.name], ["standalone", "/", "/", "DuoExpenses"]);
  for (const { src, sizes } of manifest.icons) {
    const png = read(src.slice(1));
    assert.equal(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, sizes); // width and height in the PNG header
  }
});

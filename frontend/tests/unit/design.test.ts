import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const sources = readdirSync(new URL("../../src", import.meta.url), { recursive: true, encoding: "utf8" })
  .filter((name) => name.endsWith(".ts"));

test("styles.css is exactly the approved prototype's stylesheet", () => {
  const prototype = read("../docs/design/DuoExpenses.html");
  assert.equal(read("src/styles.css"), prototype.match(/<style>\n(.*?)<\/style>/s)![1]);
});

test("the source uses no unsafe HTML, browser storage, logging or external address", () => {
  assert.ok(sources.length > 15);
  for (const name of sources) {
    const code = read(`src/${name}`).replaceAll("http://www.w3.org/2000/svg", "");
    for (const forbidden of [
      "innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "localStorage", "sessionStorage",
      "indexedDB", "document.cookie", "console.", "http://", "https://", "sendBeacon",
    ]) assert.ok(!code.includes(forbidden), `${name} contains ${forbidden}`);
  }
});

test("no household name is written in the source", () => {
  for (const name of sources) assert.doesNotMatch(read(`src/${name}`), /gabriel|conner/i, name);
});

test("the published policy is the approved one", () => {
  const policy = (text: string) => text.match(/Content-Security-Policy: (.+)/)![1];
  assert.equal(policy(read("public/_headers")), policy(read("../docs/security.md")));
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCents, toDecimal, usd } from "../../src/money.ts";

test("amounts are US dollars with separators and exactly two decimals", () => {
  for (const [cents, text] of [
    [0, "$0.00"], [-0, "$0.00"], [8450, "$84.50"], [125000, "$1,250.00"], [-3525, "-$35.25"], [1, "$0.01"], [-1, "-$0.01"],
    [100, "$1.00"], [123456789, "$1,234,567.89"], [9007199254740991, "$90,071,992,547,409.91"],
  ] as const) assert.equal(usd(cents), text);
});

test("typed amounts become exact cents", () => {
  for (const [text, cents] of [
    ["84.50", 8450], ["84.5", 8450], ["84", 8400], [" 84.50 ", 8450], ["-35.25", -3525], ["0.01", 1], ["1.10", 110],
    ["$1,250.00", 125000], ["1,250", 125000], ["1,234,567.89", 123456789], ["-$5", -500], ["$-5", -500], ["84,50", 8450],
    ["084.50", 8450], ["19.99", 1999], ["90071992547409.91", 9007199254740991],
  ] as const) assert.equal(parseCents(text), cents, text);
  for (const text of [
    "", "-", ".", "0", "0.00", "-0.00", "abc", "1.234", "1,23,4", "12,34.5", "1.", ".5", "1e3", "--5", "+5", "5-", "1 000",
    "90071992547409.92", "Infinity", "٥",
  ]) assert.equal(parseCents(text), null, text);
});

test("the API's decimal text converts back to the same cents", () => {
  for (const cents of [1, -1, 99, 100, 8450, -3525, 9007199254740991]) {
    assert.equal(parseCents(toDecimal(cents)), cents);
    assert.match(toDecimal(cents), /^-?\d+\.\d{2}$/);
  }
});

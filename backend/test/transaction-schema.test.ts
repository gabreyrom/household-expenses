import assert from "node:assert/strict";
import { test } from "node:test";
import { transactionSchema } from "../src/transaction-schema.ts";

const valid = {
  transaction_id: "550e8400-e29b-41d4-a716-446655440000",
  date_timestamp: "2026-12-23T22:30:00Z",
  paid_by: 1,
  merchant: "Target",
  amount: "84.50",
};
const NOW = Date.parse("2026-12-24T12:00:00Z");

const parse = (changes: object) => transactionSchema.safeParse({ ...valid, ...changes });
function rejects(field: string, values: unknown[]) {
  for (const value of values) {
    const result = parse({ [field]: value });
    assert.equal(result.success, false, `accepted ${field}: ${JSON.stringify(value)}`);
    assert.equal(result.error?.issues[0]?.path[0], field);
  }
}

test("amount converts exactly to cents", () => {
  const cases: [string, number][] = [
    ["84.50", 8450], ["84.5", 8450], ["84", 8400], ["0.01", 1],
    ["0.29", 29], ["1.10", 110], ["1.15", 115], ["4.35", 435],
    ["90071992547409.91", Number.MAX_SAFE_INTEGER],
  ];
  for (const [amount, cents] of cases) {
    assert.equal(parse({ amount }).data?.amount_cents, cents, amount);
    assert.equal(parse({ amount: `-${amount}` }).data?.amount_cents, -cents, `-${amount}`);
  }
});

test("amount accepts leading zeros", () => {
  const cases: [string, number][] = [
    ["084.50", 8450], ["0084", 8400], ["00.01", 1], ["-084.50", -8450],
    ["00090071992547409.91", Number.MAX_SAFE_INTEGER],
  ];
  for (const [amount, cents] of cases) {
    assert.equal(parse({ amount }).data?.amount_cents, cents, amount);
  }
  rejects("amount", ["000", "00.00", "-00.0", "084.500", "00090071992547409.92"]);
});

test("amount rejects zero, unsafe and malformed values", () => {
  rejects("amount", [
    "0", "0.0", "0.00", "-0", "-0.00",
    "90071992547409.92", "-90071992547409.92", "9".repeat(500),
    "", " ", "1.234", ".5", "5.", "+5", "--5", "- 5", "1e3", "0x10", " 5", "5\n",
    "84,50", "1,000.00", "$5", "NaN", "Infinity", "٥", 84.5, null, undefined,
  ]);
});

test("transaction_id must be UUID v4 and is lowercased", () => {
  const upper = parse({ transaction_id: valid.transaction_id.toUpperCase() });
  assert.equal(upper.data?.transaction_id, valid.transaction_id);
  rejects("transaction_id", [
    "550e8400-e29b-11d4-a716-446655440000", // version 1
    "550e8400-e29b-41d4-c716-446655440000", // wrong variant
    "550e8400e29b41d4a716446655440000", "not-a-uuid", "", 1, null, undefined,
  ]);
});

test("date_timestamp must be a real UTC time and is normalized", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const cases: [string, string][] = [
    ["2026-12-23T22:30:00Z", "2026-12-23T22:30:00.000Z"],
    ["2026-12-23T22:30:00.5Z", "2026-12-23T22:30:00.500Z"],
    ["2026-12-23T22:30:00.123456Z", "2026-12-23T22:30:00.123Z"],
    ["2024-02-29T00:00:00Z", "2024-02-29T00:00:00.000Z"],
    ["1999-01-01T00:00:00Z", "1999-01-01T00:00:00.000Z"],
  ];
  for (const [input, output] of cases) {
    assert.equal(parse({ date_timestamp: input }).data?.date_timestamp, output);
  }
  rejects("date_timestamp", [
    "2025-02-29T00:00:00Z", "2026-02-30T00:00:00Z", "2026-13-01T00:00:00Z",
    "2026-12-23T24:00:00Z", "2026-12-23T22:30Z", "2026-12-23T22:30:00",
    "2026-12-23T16:30:00-06:00", "2026-12-23T22:30:00+00:00",
    "2026-12-23", "yesterday", "", 1766529000, null, undefined,
  ]);
});

test("date_timestamp allows exactly five minutes in the future", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  assert.equal(parse({ date_timestamp: "2026-12-24T12:05:00.000Z" }).success, true);
  rejects("date_timestamp", ["2026-12-24T12:05:00.001Z", "2027-12-24T12:00:00Z"]);
});

test("merchant is trimmed and limited to 100 characters", () => {
  assert.equal(parse({ merchant: "  Target \n" }).data?.merchant, "Target");
  assert.equal(parse({ merchant: "Café 🎉" }).data?.merchant, "Café 🎉");
  assert.equal(parse({ merchant: ` ${"a".repeat(100)} ` }).data?.merchant, "a".repeat(100));
  rejects("merchant", ["", "   ", "\t\n", "a".repeat(101), 5, null, undefined]);
});

test("merchant rejects control characters and malformed Unicode", () => {
  rejects("merchant", ["\0abc", "a\nb", "a\u007fb", "a\u0085b", "\ud800", "a\udc00b"]);
});

test("unexpected fields and non-objects are rejected", () => {
  for (const extra of [{ user_id: 1 }, { userId: 1 }, { amount_cents: 1 }, { note: "x" }]) {
    assert.equal(parse(extra).error?.issues[0]?.code, "unrecognized_keys");
  }
  for (const body of [null, [], "text", 1]) {
    assert.equal(transactionSchema.safeParse(body).success, false);
  }
});

test("paid_by is required and must be a positive whole number", () => {
  assert.equal(parse({ paid_by: 2 }).data?.paid_by, 2);
  rejects("paid_by", [0, -1, 1.5, "1", 2 ** 53, null, undefined, [1]]);
});

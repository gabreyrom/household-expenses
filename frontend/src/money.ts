// The only place that formats or reads money. Amounts are always whole cents.

/** $1,250.00 or -$35.25. Uses no division result as text, so no cent is ever rounded. */
export function usd(cents: number): string {
  const size = Math.abs(cents);
  const dollars = Math.trunc(size / 100).toLocaleString("en-US");
  return `${cents < 0 ? "-" : ""}$${dollars}.${String(size % 100).padStart(2, "0")}`;
}

/** The decimal text the API expects and that forms show: "84.50". */
export function toDecimal(cents: number): string {
  const size = Math.abs(cents);
  return `${cents < 0 ? "-" : ""}${Math.trunc(size / 100)}.${String(size % 100).padStart(2, "0")}`;
}

/**
 * Reads what someone typed, or returns null if it is not a clear, nonzero amount.
 * Accepts "84.5", "$1,250.00" and, because some keyboards only offer a comma,
 * "84,50".
 */
export function parseCents(text: string): number | null {
  let value = text.trim().replace(/^(-?)\s*\$\s*/, "$1").replace(/^\$-/, "-");
  if (/^-?\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(value)) value = value.replaceAll(",", "");
  const match = value.match(/^(-?)(\d+)(?:[.,](\d{1,2}))?$/);
  if (!match) return null;
  const cents = Number(match[2] + (match[3] ?? "").padEnd(2, "0"));
  if (!Number.isSafeInteger(cents) || cents === 0) return null;
  return match[1] ? -cents : cents;
}

import { badge } from "./badges.ts";
import { formatDay } from "./dates.ts";
import { h, icon, svg } from "./dom.ts";
import { usd } from "./money.ts";
import { paymentSheet, settlementSheet, transactionSheet } from "./sheets.ts";
import { nameOf, type Settlement, state, type Transaction } from "./state.ts";
import type { Outstanding } from "./types.ts";
import { METHODS, owes } from "./words.ts";

export const empty = (text: string, action?: Node) => h("div", { class: "empty" }, text, action);

export const title = (text: string, action?: Node) => h("div", { class: "title" }, h("h1", {}, text), action);

function row(mark: Node, name: string, detail: string, cents: number, open: () => void) {
  return h("button", { class: "row", type: "button", onclick: open },
    mark,
    h("span", { class: "desc" }, h("b", {}, name), h("small", {}, detail)),
    h("span", { class: "amt" }, usd(cents)),
    icon("right", 15));
}

export const transactionRow = (item: Transaction) =>
  row(badge(item.merchant), item.merchant, `${formatDay(item.day)} · Paid by ${nameOf(item.paid_by)}`,
    item.amount_cents, () => transactionSheet(item));

export const settlementRow = (item: Settlement) =>
  row(h("span", { class: "badge" }, icon("Settlements")),
    `${nameOf(item.from_user_id)} → ${nameOf(item.to_user_id)}`,
    `${formatDay(item.day)} · ${METHODS[item.payment_method] ?? item.payment_method}`,
    item.amount_cents, () => settlementSheet(item));

const wave = () =>
  svg("svg", { "aria-hidden": "true", viewBox: "0 0 360 250", preserveAspectRatio: "none", class: "wave" },
    ...Array.from({ length: 58 }, (_, i) => svg("path", {
      d: `M ${40 + i * 3} 310 C ${320 + i * 3} ${210 - i * 4} ${60 + i * 4} ${75 + i * 4} 400 ${-70 + i * 3}`,
      fill: "none", stroke: "white", "stroke-width": ".75", opacity: 0.18 + 0.6 * Math.sin((i / 58) * Math.PI),
    })));

/** The metallic card. Its balance is always exactly what GET /balances returned. */
export function wallet() {
  const { balances, settlements } = state.data!;
  const outstanding: Outstanding | null = balances.outstanding;
  const last = settlements[0]; // newest first
  return h("section", { class: "card wallet", "aria-label": "Outstanding balance" },
    wave(),
    h("span", { class: "label" }, "Outstanding balance"),
    h("div", { class: "big" }, usd(outstanding?.amount_cents ?? 0)),
    h("div", {}, owes(outstanding)),
    h("button", { class: "primary", type: "button", onclick: () => paymentSheet() },
      outstanding ? "Settle up" : "Record payment", icon("arrow", 16)),
    h("button", { class: "last", type: "button", onclick: () => (last ? settlementSheet(last) : paymentSheet()) },
      h("small", {}, last ? `Last payment · ${formatDay(last.day)}` : "Last payment"),
      h("b", {}, last ? `${nameOf(last.from_user_id)} · ${usd(last.amount_cents)}` : "None yet")));
}

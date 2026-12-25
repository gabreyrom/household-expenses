import { cumulativeMonth } from "../analytics.ts";
import { empty, title, transactionRow, wallet } from "../components.ts";
import { formatDay, monthStart, today } from "../dates.ts";
import { h, icon, svg } from "../dom.ts";
import { usd } from "../money.ts";
import { expenseSheet } from "../sheets.ts";
import { state } from "../state.ts";

export const addButton = () =>
  h("button", { class: "primary", type: "button", onclick: () => expenseSheet() }, icon("plus"), " Add");

function monthly(go: (tab: string) => void) {
  const day = today();
  const totals = cumulativeMonth(state.data!.transactions, day);
  const [low, high] = [Math.min(...totals), Math.max(...totals)];
  const y = (value: number) => 87 - (78 * (value - low)) / (high - low || 1);
  const points = totals.map((value, i) => `${4 + (352 * i) / (totals.length - 1)},${y(value)}`).join(" ");
  // The shaded area normally reaches the bottom; below zero it reaches the zero line.
  const base = low < 0 ? y(0) : 99;
  return h("button", { class: "card monthly", type: "button", onclick: () => go("Information") },
    h("span", { class: "between" },
      h("span", { class: "label" }, `${formatDay(day, { month: "long" })} spending`), icon("arrow", 18)),
    h("span", { class: "big" }, usd(totals.at(-1)!)),
    svg("svg", { class: "spark", viewBox: "0 0 360 100", preserveAspectRatio: "none", "aria-hidden": "true" },
      svg("defs", {}, svg("linearGradient", { id: "fade", x2: 0, y2: 1 },
        svg("stop", { "stop-color": "#fff", "stop-opacity": ".28" }),
        svg("stop", { offset: 1, "stop-color": "#fff", "stop-opacity": 0 }))),
      svg("polygon", { points: `4,${base} ${points} 356,${base}`, fill: "url(#fade)" }),
      low < 0 && svg("line", { class: "zero", x1: 4, x2: 356, y1: base, y2: base, stroke: "#97979f", "stroke-dasharray": "4 4" }),
      svg("polyline", {
        points, stroke: "#f4f5f6", "stroke-linecap": "round", "stroke-linejoin": "round", fill: "none", "stroke-width": 2.7,
      }),
      svg("circle", { cx: 356, cy: y(totals.at(-1)!), r: 4, fill: "white" })),
    h("span", { class: "between axis" }, h("small", {}, formatDay(monthStart(day))), h("small", {}, "Today")));
}

export function home(main: HTMLElement, go: (tab: string) => void) {
  const update = () => {
    const latest = state.data!.transactions.slice(0, 5);
    main.replaceChildren(
      title("Home", addButton()),
      h("div", { class: "grid" }, wallet(), monthly(go)),
      h("div", { class: "between heading" },
        h("h2", {}, "Latest transactions"),
        h("button", { class: "link", type: "button", onclick: () => go("Transactions") }, "See all ", icon("right", 15))),
      h("section", { class: "list" },
        ...(latest.length ? latest.map(transactionRow) : [empty("No transactions yet")])));
  };
  update();
  return update;
}

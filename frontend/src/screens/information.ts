import { type Period, scaleAroundZero, spendingByMerchant, spendingByPeriod } from "../analytics.ts";
import { badge } from "../badges.ts";
import { empty, title } from "../components.ts";
import { addDays, formatDay, today } from "../dates.ts";
import { h, icon } from "../dom.ts";
import { usd } from "../money.ts";
import { state } from "../state.ts";

const PERIODS = 6;
const BAR_HEIGHT = 147;

export function information(main: HTMLElement) {
  let period: Period = "monthly";
  let offset = 0;
  let selected = 0;

  function caption(start: string) {
    return period === "weekly"
      ? `${formatDay(start)} – ${formatDay(addDays(start, 6), { month: "short", day: "numeric", year: "numeric" })}`
      : formatDay(start, { month: "long", year: "numeric" });
  }

  function show(changes: { period?: Period; offset?: number; selected?: number } = {}) {
    ({ period, offset, selected } = { period, offset, selected, ...changes });
    render();
  }

  function bars(periods: ReturnType<typeof spendingByPeriod>) {
    const scale = scaleAroundZero(periods.map(({ total }) => total), BAR_HEIGHT);
    return h("div", { class: scale.below ? "bars with-zero" : "bars" }, ...periods.map(({ start, total }, i) => {
      const bar = h("div", { class: total < 0 ? "bar negative" : "bar" });
      const height = Math.max(2, Math.round(scale.size(total)));
      bar.style.height = `${height}px`;
      // With negative periods, every bar starts at a shared zero line.
      if (scale.below) bar.style.bottom = `${Math.round(scale.below) - (total < 0 ? height : 0)}px`;
      const plot = scale.below ? h("div", { class: "plot" }, bar) : bar;
      if (scale.below) plot.style.setProperty("--zero", `${Math.round(scale.below)}px`);
      return h("button", {
        class: i === selected && "chosen", type: "button", "aria-pressed": String(i === selected),
        "aria-label": `${caption(start)}: ${usd(total)}`, title: usd(total),
        onclick: () => show({ selected: i }),
      }, plot, h("span", {}, period === "weekly"
        ? formatDay(start, { month: "numeric", day: "numeric" }) : formatDay(start, { month: "short" })));
    }).reverse());
  }

  function merchants(totals: [string, number][]) {
    const scale = scaleAroundZero(totals.map(([, cents]) => cents), 100);
    return totals.map(([merchant, cents]) => {
      const fill = h("div", { class: cents < 0 && "negative" });
      fill.style.width = `${scale.size(cents)}%`;
      if (scale.below) fill.style.marginLeft = `${scale.below - (cents < 0 ? scale.size(cents) : 0)}%`;
      return h("div", { class: "row" }, badge(merchant),
        h("div", { class: "desc" }, h("b", {}, merchant), h("div", { class: "track" }, fill)),
        h("span", { class: "amt" }, usd(cents)));
    });
  }

  function render() {
    // Rebuilding replaces the pressed button, so its keyboard focus is restored.
    const focused = [...main.querySelectorAll("button")].indexOf(document.activeElement as HTMLButtonElement);
    const { transactions } = state.data!;
    const periods = spendingByPeriod(transactions, period, today(), offset, PERIODS);
    const chosen = periods[selected]!;
    const totals = spendingByMerchant(chosen.items);
    const oldest = transactions.at(-1)?.day;
    const choose = (value: Period, text: string) => h("button", {
      class: value === period && "active", type: "button", "aria-pressed": String(value === period),
      onclick: () => show({ period: value, offset: 0, selected: 0 }),
    }, text);

    main.replaceChildren(
      title("Information"),
      h("div", { class: "grid info" },
        h("section", { class: "card" },
          h("div", { class: "between" }, h("h2", {}, "Spending"),
            h("div", { class: "segment" }, choose("monthly", "Monthly"), choose("weekly", "Weekly"))),
          h("div", { class: "big" }, usd(chosen.total)),
          h("small", {}, caption(chosen.start)),
          bars(periods),
          h("div", { class: "between pages" },
            h("button", {
              class: "pill", type: "button", "aria-label": "Earlier periods",
              disabled: !oldest || oldest >= periods.at(-1)!.start,
              onclick: () => show({ offset: offset + PERIODS, selected: 0 }),
            }, icon("left", 15)),
            h("button", {
              class: "pill", type: "button", "aria-label": "Later periods", disabled: offset === 0,
              onclick: () => show({ offset: offset - PERIODS, selected: 0 }),
            }, icon("right", 15)))),
        h("section", { class: "card" },
          h("h2", {}, "By merchant"),
          h("p", { class: "muted caption" }, caption(chosen.start)),
          ...(totals.length ? merchants(totals)
            : [empty(transactions.length ? "No transactions in this period" : "No transactions yet")]))));
    if (focused >= 0) main.querySelectorAll("button")[focused]?.focus();
  }

  render();
  return render;
}

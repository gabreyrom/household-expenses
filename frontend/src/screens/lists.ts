import { merchantKey, normalizeMerchant } from "../../../backend/src/merchants.ts";
import { empty, settlementRow, title, transactionRow, wallet } from "../components.ts";
import { h } from "../dom.ts";
import { type List, loadAll, state, wantDeleted } from "../state.ts";
import { addButton } from "./home.ts";

type Filters = { search: string; paid_by: string; status: string; from: string; through: string };
const NO_FILTERS: Filters = { search: "", paid_by: "", status: "active", from: "", through: "" };

/** Transactions and Payment history: filters, then one page of results. */
function listScreen<T extends { id: string; day: string }>(main: HTMLElement, options: {
  list: List;
  pageSize: number;
  noun: string;
  before: () => Node[];
  row: (item: T) => Node;
  matches: (item: T, filters: Filters) => boolean;
  withMerchants: boolean;
}) {
  let filters: Filters;
  let page: number;
  const top = h("div", {});
  const results = h("div", { id: "results" });
  const filterArea = h("div", {});

  const change = (name: keyof Filters) => (event: Event) => {
    filters[name] = (event.target as HTMLInputElement).value;
    page = 0;
    if (filters.status === "deleted") wantDeleted(options.list);
    showResults();
  };

  // Built once, so refreshing never interrupts someone who is typing.
  function reset() {
    filters = { ...NO_FILTERS };
    page = 0;
    const date = (label: string, name: "from" | "through") =>
      h("label", { class: "filterdate" }, label, h("input", { type: "date", onchange: change(name) }));
    filterArea.replaceChildren(
      h("div", { class: "filters" },
        options.withMerchants && h("input", {
          placeholder: "Search merchants", "aria-label": "Search merchants", autocomplete: "off", oninput: change("search"),
        }),
        options.withMerchants && h("select", { "aria-label": "Paid by", onchange: change("paid_by") },
          h("option", { value: "" }, "Both payers"),
          ...state.data!.members.map(({ user_id, user_name }) => h("option", { value: user_id }, user_name))),
        h("select", { "aria-label": "Status", onchange: change("status") },
          h("option", { value: "active" }, "Active"), h("option", { value: "deleted" }, "Deleted"))),
      h("div", { class: "filters" }, date("From", "from"), date("Through", "through"),
        h("button", { class: "link", type: "button", onclick: () => { reset(); showResults(); } }, "Clear filters")));
  }

  function showResults() {
    const deleted = filters.status === "deleted";
    const all = (deleted ? state.data!.deleted[options.list] : state.data![options.list]) as unknown as T[] | undefined;
    if (!all) {
      const retry = h("button", { class: "link", type: "button", onclick: () => void loadAll() }, "Try again");
      results.replaceChildren(h("section", { class: "list" },
        state.failure ? empty("Could not load deleted records. ", retry) : empty("Loading…")));
      return;
    }
    const found = all.filter((item) =>
      (!filters.from || item.day >= filters.from) && (!filters.through || item.day <= filters.through) &&
      options.matches(item, filters));
    page = Math.min(page, Math.max(0, Math.ceil(found.length / options.pageSize) - 1));
    const first = page * options.pageSize;
    const shown = found.slice(first, first + options.pageSize);
    const turn = (by: number) => () => { page += by; showResults(); scrollTo(0, 0); };
    const nothing = all.length > 0
      ? `No matching ${options.noun}`
      : deleted ? `No deleted ${options.noun}` : `No ${options.noun} yet`;
    results.replaceChildren(
      h("section", { class: "list" }, ...(shown.length ? shown.map(options.row) : [empty(nothing)])),
      ...(shown.length ? [h("div", { class: "between pages" },
        h("button", { class: "pill", type: "button", disabled: page === 0, onclick: turn(-1) }, "Newer"),
        h("small", {}, `${first + 1}–${first + shown.length} of ${found.length}`),
        h("button", {
          class: "pill", type: "button", disabled: first + shown.length >= found.length, onclick: turn(1),
        }, "Older"))] : []));
  }

  const update = () => {
    top.replaceChildren(...options.before());
    showResults();
  };
  reset();
  main.replaceChildren(top, filterArea, results);
  update();
  return update;
}

export const transactionsScreen = (main: HTMLElement) => {
  main.replaceChildren();
  return listScreen(main, {
    list: "transactions", pageSize: 20, noun: "transactions", withMerchants: true, row: transactionRow,
    before: () => [title("Transactions", addButton())],
    matches: (item, { search, paid_by }) =>
      (!paid_by || item.paid_by === Number(paid_by)) &&
      merchantKey(item.merchant).includes(merchantKey(normalizeMerchant(search))),
  });
};

export const settlementsScreen = (main: HTMLElement) =>
  listScreen(main, {
    list: "settlements", pageSize: 10, noun: "payments", withMerchants: false, row: settlementRow,
    before: () => [title("Settlements"), wallet(), h("div", { class: "heading" }, h("h2", {}, "Payment history"))],
    matches: () => true,
  });

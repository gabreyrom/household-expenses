import { EQUAL_SPLIT, sharesOf } from "../../backend/src/split.ts";
import { isOther, MERCHANT_NAMES, normalizeMerchant, OTHER } from "../../backend/src/merchants.ts";
import { api, ApiError, ConnectionError, SessionEnded } from "./api.ts";
import { formatDay, timestampFor, today } from "./dates.ts";
import { closeSheet, h, notify, openSheet } from "./dom.ts";
import { type Change, estimateAfter } from "./estimate.ts";
import { saveOnSubmit } from "./forms.ts";
import { parseCents, toDecimal, usd } from "./money.ts";
import { disablePush, enablePush, type PushStatus, syncPush } from "./push.ts";
import { nameOf, otherMember, type Settlement, state, type Transaction } from "./state.ts";
import type { Balances, Member, Outstanding } from "./types.ts";
import { owesHowMuch, METHODS } from "./words.ts";

const LONG_DATE = { year: "numeric", month: "long", day: "numeric" } as const;
const INVALID_AMOUNT = "Enter a valid, nonzero amount.";

const primary = (text: string) => h("button", { class: "primary" }, text);
const secondary = (text: string, onclick: () => void, danger = false) =>
  h("button", { class: danger ? "secondary danger" : "secondary", type: "button", onclick }, text);

const option = (value: string | number, text: string, selected: boolean) =>
  h("option", { value, selected }, text);

const dateField = (day: string) =>
  h("label", {}, "Date", h("input", { type: "date", name: "day", min: "1900-01-01", max: today(), required: true, value: day }));

/** Reads the date, or shows why it cannot be used. Some phones ignore the input's own limits. */
function readDay(fields: FormData, showError: (message: string) => void): string | null {
  const day = String(fields.get("day"));
  if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day >= "1900-01-01" && day <= today()) return day;
  showError("Choose a date up to today.");
  return null;
}

// --- Details, deletion and restoration ---

function recordSheet(heading: string, summary: string, cents: number, who: string, deleted: boolean, options: {
  path: string; change: Change; edit?: () => void; split?: HTMLElement;
}) {
  const choices = h("div", {},
    options.edit && h("button", { class: "primary", type: "button", onclick: options.edit }, "Edit expense"),
    secondary(deleted ? "Restore" : "Delete", confirm, !deleted));
  openSheet(heading, h("p", {}, summary), h("div", { class: "big" }, usd(cents)), h("p", {}, who), options.split, choices);

  function confirm() {
    const estimate = h("p", { class: "muted" }, "Estimating the balance…");
    const form = h("form", {}, estimate, primary(deleted ? "Confirm restore" : "Confirm deletion"),
      secondary("Cancel", closeSheet));
    options.split?.remove(); // one decision at a time
    choices.replaceWith(form);
    saveOnSubmit(form, {
      prepare: () => () =>
        deleted ? api("POST", `${options.path}/restore`) : api("DELETE", options.path),
      saved: deleted ? "Restored" : "Moved to deleted",
    });
    const label = `Estimate after ${deleted ? "restoring" : "deleting"}`;
    api<Balances>("GET", "/balances").then(
      (balances) => { estimate.textContent = `${label} · ${owesHowMuch(estimateAfter(balances, options.change))}`; },
      (error) => { if (!(error instanceof SessionEnded)) estimate.textContent = `${label} · Not available`; },
    );
  }
}

/** Who bears how much. Only here can it be changed; a deleted transaction must be restored first. */
function splitSection(item: Transaction, deleted: boolean) {
  const [first, second] = state.data!.members as [Member, Member];
  const side = ({ user_name }: Member) => ({ name: user_name, percent: h("small"), amount: h("b") });
  const sides = [side(first), side(second)] as const;
  const slider = h("input", {
    type: "range", name: "split", min: 0, max: 100, step: 5, value: item.user_1_percent,
    "aria-label": `${first.user_name}'s share`, oninput: show,
  });
  const reset = h("button", { class: "link", type: "button", onclick: () => {
    slider.value = String(EQUAL_SPLIT);
    show();
    slider.focus(); // this button is now disabled, so it cannot keep the focus
  } }, "Reset to 50/50");
  const save = primary("Save split");

  function show() {
    const percent = Number(slider.value);
    const shares = sharesOf(item.amount_cents, percent);
    sides.forEach(({ name, percent: text, amount }, i) => {
      text.textContent = `${name} · ${i ? 100 - percent : percent}%`;
      amount.textContent = usd(shares[i]!);
    });
    slider.setAttribute("aria-valuetext", sides.map((each) => `${each.percent.textContent}, ${each.amount.textContent}`).join("; "));
    slider.style.setProperty("--value", String(percent / 100));
    reset.disabled = percent === EQUAL_SPLIT;
    save.disabled = percent === item.user_1_percent;
  }
  show();

  const content = [
    h("h3", {}, "Split"),
    h("div", { class: "between shares" }, ...sides.map(({ percent, amount }) => h("div", {}, percent, amount))),
  ];
  if (deleted) return h("section", { class: "split" }, ...content);
  const form = h("form", { class: "split" }, ...content, slider, h("div", { class: "between" }, reset, save));
  saveOnSubmit(form, {
    saved: "Split updated",
    prepare() {
      const user_1_percent = Number(slider.value);
      return () => api("PUT", `/transactions/${item.id}/split`, { user_1_percent });
    },
  });
  return form;
}

export function transactionSheet(item: Transaction) {
  const deleted = item.deleted_at !== null;
  recordSheet("Transaction", `${item.merchant} · ${formatDay(item.day, LONG_DATE)}`, item.amount_cents,
    `Paid by ${nameOf(item.paid_by)}`, deleted, {
      path: `/transactions/${item.id}`,
      change: {
        kind: "expense", paid_by: item.paid_by, cents: deleted ? item.amount_cents : -item.amount_cents,
        user_1_percent: item.user_1_percent,
      },
      split: splitSection(item, deleted),
      ...(!deleted && { edit: () => expenseSheet(item) }),
    });
}

export function settlementSheet(item: Settlement) {
  const deleted = item.deleted_at !== null;
  recordSheet("Payment", `${METHODS[item.payment_method] ?? item.payment_method} · ${formatDay(item.day, LONG_DATE)}`,
    item.amount_cents, `${nameOf(item.from_user_id)} → ${nameOf(item.to_user_id)}`, deleted, {
      path: `/settlements/${item.id}`,
      change: {
        kind: "settlement", from: item.from_user_id, to: item.to_user_id,
        cents: deleted ? item.amount_cents : -item.amount_cents,
      },
    });
}

// --- Expenses ---

/** Adds an expense, or edits the given one. */
export function expenseSheet(item?: Transaction) {
  const id = crypto.randomUUID(); // one ID for this form, however often it is sent
  const known = item && MERCHANT_NAMES.includes(item.merchant);

  const customName = h("input", {
    name: "custom", maxlength: 100, placeholder: "Merchant name", autocomplete: "off",
    value: item && !known ? item.merchant : "",
  });
  const customField = h("label", {}, "Merchant name", customName);
  const merchant = h("select", { name: "merchant", required: true, onchange: showCustom },
    h("option", { value: "", disabled: true, selected: !item }, "Select a merchant"),
    ...MERCHANT_NAMES.map((name) => option(name, name, item?.merchant === name)),
    option(OTHER, OTHER, Boolean(item) && !known));
  function showCustom() {
    customField.hidden = merchant.value !== OTHER;
    customName.required = !customField.hidden;
  }
  showCustom();

  const amount = h("input", {
    name: "amount", inputmode: "decimal", required: true, placeholder: "0.00", autocomplete: "off",
    value: item ? toDecimal(item.amount_cents) : "",
  });
  // Phone number pads have no minus key, so refunds need this button.
  const sign = h("button", {
    class: "sign", type: "button", "aria-label": "Switch between expense and refund",
    onclick: () => { amount.value = amount.value.startsWith("-") ? amount.value.slice(1) : `-${amount.value}`; },
  }, "+/−");

  const form = h("form", {},
    h("label", {}, "Merchant", merchant),
    customField,
    h("div", { class: "field" }, h("label", {}, "Amount (USD)", amount), sign),
    h("label", {}, "Paid by", h("select", { name: "paid_by" }, ...state.data!.members.map(({ user_id, user_name }) =>
      option(user_id, user_name, user_id === (item?.paid_by ?? state.user!.user_id))))),
    dateField(item?.day ?? today()),
    primary("Save expense"));
  openSheet(item ? "Edit expense" : "Add expense", form, secondary("Record a payment", () => paymentSheet()));

  saveOnSubmit(form, {
    saved: item ? "Expense updated" : "Expense added",
    prepare(showError) {
      const fields = new FormData(form);
      const name = normalizeMerchant(merchant.value === OTHER ? customName.value : merchant.value);
      if (!name || isOther(name)) return showError("Enter the merchant's name."), null;
      const cents = parseCents(amount.value);
      if (cents === null) return showError(INVALID_AMOUNT), null;
      const day = readDay(fields, showError);
      if (!day) return null;
      const paid_by = Number(fields.get("paid_by"));

      if (!item) {
        const body = {
          transaction_id: id, date_timestamp: timestampFor(day), merchant: name, amount: toDecimal(cents), paid_by,
        };
        return () => api("POST", "/transactions", body);
      }
      // Only what changed, so the original time survives and nobody else's edit is undone.
      const changes = {
        ...(name !== item.merchant && { merchant: name }),
        ...(cents !== item.amount_cents && { amount: toDecimal(cents) }),
        ...(paid_by !== item.paid_by && { paid_by }),
        ...(day !== item.day && { date_timestamp: timestampFor(day) }),
      };
      if (Object.keys(changes).length === 0) return showError("Nothing was changed."), null;
      return () => api("PATCH", `/transactions/${item.id}`, changes);
    },
  });
}

// --- Payments ---

type Payment = { id: string; from: number; cents: number; day: string; sentAt?: string };
type Match = { settlement_id: string; date_timestamp: string; created_by: number; created_at: string };
type Warnings = { overpayment: number; matches: Match[] };

const owedBy = (userId: number, outstanding: Outstanding | null) =>
  outstanding?.from_user_id === userId ? outstanding.amount_cents : 0;

/** First step: who paid, how much and when. */
export function paymentSheet(draft?: Payment) {
  const { members, balances: { outstanding } } = state.data!;
  const id = draft?.id ?? crypto.randomUUID(); // kept through every step and warning
  const from = draft?.from ?? outstanding?.from_user_id ?? state.user!.user_id;
  const cents = draft?.cents ?? outstanding?.amount_cents;

  const review = primary("Review payment");
  const error = h("small", { class: "danger error", role: "alert" });
  const form = h("form", {},
    h("p", {}, owesHowMuch(outstanding)),
    h("label", {}, "From → To", h("select", { name: "from" }, ...members.map(({ user_id, user_name }) =>
      option(user_id, `${user_name} → ${nameOf(otherMember(user_id))}`, user_id === from)))),
    h("label", {}, "Amount (USD)", h("input", {
      name: "amount", inputmode: "decimal", required: true, placeholder: "0.00", autocomplete: "off",
      value: cents ? toDecimal(cents) : "",
    })),
    dateField(draft?.day ?? today()),
    error, review);
  openSheet("Record payment", form);

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (review.disabled) return;
    error.textContent = "";
    const fields = new FormData(form);
    const amount = parseCents(String(fields.get("amount")));
    if (amount === null || amount < 0) { error.textContent = "Enter a valid amount above zero."; return; }
    const day = readDay(fields, (message) => { error.textContent = message; });
    if (!day) return;
    const payment = { id, from: Number(fields.get("from")), cents: amount, day };
    review.disabled = true;
    try {
      const balances = await api<Balances>("GET", "/balances");
      if (!form.isConnected) return;
      const overpayment = Math.max(0, amount - owedBy(payment.from, balances.outstanding));
      confirmPayment(payment, balances, { overpayment, matches: [] });
    } catch (problem) {
      if (problem instanceof SessionEnded) return;
      review.disabled = false;
      error.textContent = (problem as Error).message;
    }
  });
}

const checkbox = (text: string) =>
  h("label", { class: "check" }, h("input", { type: "checkbox", required: true }), ` ${text}`);

/** Second step: shows the estimate and every warning that needs an explicit confirmation. */
function confirmPayment(payment: Payment, balances: Balances | null, warnings: Warnings, message = "") {
  const to = otherMember(payment.from);
  const change: Change = { kind: "settlement", from: payment.from, to, cents: payment.cents };
  const time = (timestamp: string) => new Date(timestamp).toLocaleTimeString("en-US",
    { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });

  const form = h("form", {},
    warnings.overpayment > 0 && checkbox(`Confirm overpayment of ${usd(warnings.overpayment)}`),
    warnings.matches.length > 0 && checkbox("This is a separate, matching payment."),
    ...warnings.matches.map((match) => h("small", { class: "match" },
      `Same payment registered by ${nameOf(match.created_by)} at ${time(match.created_at)}`)),
    message && h("p", { class: "danger", role: "alert" }, message),
    h("small", {}, "Records a payment you already made."),
    primary("Confirm payment"),
    secondary("Back", () => paymentSheet(payment)));
  openSheet("Confirm payment",
    h("p", {}, `${nameOf(payment.from)} → ${nameOf(to)} · ${formatDay(payment.day)}`),
    h("div", { class: "big" }, usd(payment.cents)),
    balances && h("p", {}, "Estimate after payment", h("br"), h("b", {}, owesHowMuch(estimateAfter(balances, change)))),
    form);

  saveOnSubmit(form, {
    saved: "Payment recorded",
    prepare() {
      payment.sentAt ??= timestampFor(payment.day);
      const body = {
        settlement_id: payment.id,
        date_timestamp: payment.sentAt,
        from_user_id: payment.from,
        to_user_id: to,
        amount: toDecimal(payment.cents),
        payment_method: "zelle",
        // The required checkboxes above guarantee that the user approved exactly these.
        confirmed_overpayment_cents: warnings.overpayment,
        confirmed_duplicate_ids: warnings.matches.map(({ settlement_id }) => settlement_id),
      };
      return () => api("POST", "/settlements", body);
    },
    refused(error: ApiError) {
      if (error.code === "POTENTIAL_DUPLICATE_SETTLEMENT") {
        confirmPayment(payment, null, {
          overpayment: error.details.overpayment?.overpayment_cents ?? 0, matches: error.details.matching_settlements,
        }, "The same payment was registered in the last five minutes.");
        return true;
      }
      if (error.code === "OVERPAYMENT_CONFIRMATION_REQUIRED") {
        confirmPayment(payment, null, { ...warnings, overpayment: error.details.overpayment_cents },
          "The balance changed. Check the overpayment.");
        return true;
      }
      return false;
    },
  });
}

// --- Profile ---

const PUSH_STATUS: Record<PushStatus, string> = {
  on: "This device is notified when the other person adds an expense, refund or payment, or changes a split.",
  off: "Off on this device.",
  blocked: "Blocked. Allow notifications for DuoExpenses in this device's settings.",
  unsupported: "This browser does not support notifications.",
};
// Only Safari on iPhone and iPad has this property. There, notifications need the installed app.
const needsHomeScreen = () => (navigator as { standalone?: boolean }).standalone === false;

function notificationSetting() {
  let publicKey = "";
  const status = h("small", { id: "push-status", role: "status" }, "Checking…");
  const toggle = h("input", {
    type: "checkbox", role: "switch", name: "notifications", disabled: true, "aria-describedby": "push-status",
    // Without a pause before it, so that Safari accepts the tap as the reason for its prompt.
    onchange: () => void update(toggle.checked ? enablePush(publicKey) : disablePush(), !toggle.checked),
  });

  async function update(change: Promise<PushStatus>, before: boolean) {
    toggle.disabled = true;
    status.textContent = "Checking…";
    try {
      const result = await change;
      toggle.checked = result === "on";
      toggle.disabled = result === "blocked" || result === "unsupported";
      status.textContent = result === "unsupported" && needsHomeScreen()
        ? "To get notifications, add DuoExpenses to your Home Screen and open it from there." : PUSH_STATUS[result];
    } catch (problem) {
      if (problem instanceof SessionEnded) return;
      toggle.checked = before;
      toggle.disabled = !publicKey;
      status.textContent = problem instanceof ApiError || problem instanceof ConnectionError
        ? problem.message : "Notifications could not be changed. Try again.";
    }
  }

  // The key is fetched now, because nothing may delay the prompt later.
  void update(syncPush().then(async (current) => {
    if (current !== "unsupported") publicKey = (await api("GET", "/push/key")).public_key;
    return current;
  }), false);
  return h("div", { class: "setting" }, h("label", { class: "check" }, "Notifications", toggle), status);
}

export function profileSheet(signOut: () => Promise<void>) {
  const error = h("small", { class: "danger error", role: "alert" });
  const button = h("button", { class: "secondary", type: "button", onclick: async () => {
    button.disabled = true;
    error.textContent = "";
    try {
      await signOut();
    } catch (problem) {
      if (problem instanceof SessionEnded) return;
      button.disabled = false;
      const message = "You are still signed in. Check your connection and try again.";
      if (error.isConnected) error.textContent = message;
      else notify(message, 5000); // the profile was closed meanwhile
    }
  } }, "Sign out");
  openSheet("DuoExpenses", h("p", {}, "Signed in as ", h("b", {}, state.user!.user_name)), notificationSetting(), error, button);
}


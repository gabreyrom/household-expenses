import { api, ApiError, SessionEnded, whenSessionEnds } from "./api.ts";
import { empty, title } from "./components.ts";
import { $, closeSheet, h, icon } from "./dom.ts";
import { forgetDevice, syncPush } from "./push.ts";
import { home } from "./screens/home.ts";
import { information } from "./screens/information.ts";
import { settlementsScreen, transactionsScreen } from "./screens/lists.ts";
import { login } from "./screens/login.ts";
import { profileSheet } from "./sheets.ts";
import { clearState, loadAll, state, whenStateChanges } from "./state.ts";
import type { User } from "./types.ts";

const TABS = { Home: home, Transactions: transactionsScreen, Information: information, Settlements: settlementsScreen };
type Tab = keyof typeof TABS;
const main = $("main");
const header = $("header");

let update: (() => void) | null = null; // redraws the open screen, keeping its filters
let banner: HTMLElement;
let refresh: HTMLButtonElement;

// The address contains only the section's name, so the back button works.
const currentTab = (): Tab =>
  (Object.keys(TABS) as Tab[]).find((tab) => `#${tab.toLowerCase()}` === location.hash) ?? "Home";

function go(tab: string) {
  const hash = `#${tab.toLowerCase()}`;
  if (location.hash === hash) open();
  else location.hash = hash; // the hashchange listener opens it
}

function open() {
  update = null;
  render();
  scrollTo(0, 0);
}

const tryAgain = () => h("button", { class: "link", type: "button", onclick: () => void loadAll() }, "Try again");

function render() {
  if (!state.user) return;
  const tab = currentTab();
  for (const button of header.querySelectorAll("nav button")) {
    const active = button.textContent === tab;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  refresh.disabled = state.loading;
  refresh.classList.toggle("loading", state.loading);
  main.setAttribute("aria-busy", String(state.loading));

  if (!state.data) {
    banner.hidden = true;
    main.replaceChildren(title(tab), h("section", { class: "list" },
      state.failure ? empty("Could not load your data. ", tryAgain()) : empty("Loading…")));
    return;
  }
  banner.hidden = !state.failure;
  if (state.failure) {
    banner.replaceChildren(h("span", {}, state.failure === "saved"
      ? "Saved, but the figures below could not be updated. " : "Could not update. These figures may be out of date. "),
    tryAgain());
  }
  if (update) update();
  else update = TABS[tab](main, go);
}

function buildHeader(user: User) {
  refresh = h("button", {
    class: "refresh", type: "button", "aria-label": "Refresh", onclick: () => void loadAll(),
  }, icon("refresh", 18));
  header.replaceChildren(
    h("button", { class: "logo", type: "button", onclick: () => go("Home") }, h("i", {}), "DuoExpenses"),
    h("nav", { id: "nav", "aria-label": "Sections" }, ...(Object.keys(TABS) as Tab[]).map((tab) =>
      h("button", { type: "button", onclick: () => go(tab) }, icon(tab, 23), tab))),
    h("div", { class: "account" }, refresh,
      h("button", { class: "avatar", type: "button", "aria-label": `Profile: ${user.user_name}`, onclick: () => profileSheet(signOut) },
        [...user.user_name][0]?.toUpperCase())));
  header.hidden = false;
}

// --- Session ---

let expiry: ReturnType<typeof setTimeout> | undefined;

function signedIn(user: User) {
  state.user = user;
  buildHeader(user);
  update = null;
  clearTimeout(expiry);
  // The server enforces the limit; this only clears the screen on time. Browsers
  // cannot wait longer than 2^31 - 1 milliseconds.
  expiry = setTimeout(checkSession, Math.min(Math.max(0, Date.parse(user.expires_at) - Date.now()) + 1000, 2 ** 31 - 1));
  void loadAll();
  syncPush().catch(() => {}); // the profile shows the status and any problem
}

/** Removes every trace of the household from memory and from the page. */
function signedOut() {
  clearTimeout(expiry);
  clearState();
  closeSheet();
  $("notice").replaceChildren();
  $("modal").replaceChildren();
  update = null;
  header.hidden = true;
  header.replaceChildren();
  banner.hidden = true;
  banner.replaceChildren();
  history.replaceState(null, "", location.pathname);
  login(main, signedIn);
}

async function signOut() {
  try {
    await api("POST", "/auth/logout");
  } catch (error) {
    if (error instanceof SessionEnded) forgetDevice().catch(() => {}); // it had already expired
    throw error;
  }
  forgetDevice().catch(() => {});
  signedOut();
}

/** Asks the server who is signed in, before any financial request. */
async function start() {
  main.replaceChildren(empty("Loading…"));
  try {
    signedIn(await api<User>("GET", "/auth/me"));
  } catch (error) {
    if (error instanceof SessionEnded) return; // signedOut() already ran
    const message = error instanceof ApiError ? "DuoExpenses is not available right now. " : `${(error as Error).message} `;
    main.replaceChildren(empty(message, h("button", { class: "link", type: "button", onclick: start }, "Try again")));
  }
}

/** Confirms the session first, then refreshes. */
async function checkSession() {
  if (!state.user) return;
  try {
    const user = await api<User>("GET", "/auth/me");
    // Someone else signed in on another tab of this browser.
    if (user.user_id !== state.user?.user_id) { closeSheet(); return signedIn(user); }
  } catch (error) {
    if (error instanceof SessionEnded) return;
  }
  void loadAll(); // without a connection, this shows that the figures may be old
}

banner = h("div", { class: "banner", role: "status", hidden: true });
main.before(banner);
whenSessionEnds(signedOut);
whenStateChanges(render);
addEventListener("hashchange", () => {
  if (!state.user) return;
  closeSheet();
  open();
});
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") void checkSession(); });
// Safari can show a page again from memory without starting it.
addEventListener("pageshow", (event) => { if (event.persisted) void checkSession(); });
void start();

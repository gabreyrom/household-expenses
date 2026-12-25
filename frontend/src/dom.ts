type Child = Node | string | null | undefined | false;
type Props = Record<string, unknown>;

function fill<E extends Element>(element: E, props: Props, children: Child[]): E {
  for (const [name, value] of Object.entries(props)) {
    if (typeof value === "function") element.addEventListener(name.slice(2), value as EventListener);
    else if (value !== undefined && value !== null && value !== false) {
      element.setAttribute(name, value === true ? "" : String(value));
    }
  }
  // append() turns text into text nodes, so a merchant name can never become HTML.
  element.append(...children.filter((child): child is Node | string => child !== null && child !== undefined && child !== false));
  return element;
}

export const h = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]) =>
  fill(document.createElement(tag), props, children);

export const svg = (tag: string, props: Props = {}, ...children: Child[]) =>
  fill(document.createElementNS("http://www.w3.org/2000/svg", tag), props, children);

export const $ = <E extends HTMLElement>(id: string) => document.getElementById(id) as E;

const ICONS = {
  Home: "M3 10 12 3 21 10V21H15V14H9V21H3Z",
  Transactions: "M5 3H19V22L15 19 12 22 9 19 5 22Z M9 8H15 M9 13H14",
  Information: "M5 20V13H3V20Z M13 20V4H11V20Z M21 20V9H19V20Z",
  Settlements: "M3 7H21L16 2 M21 17H3L8 22",
  plus: "M12 5V19 M5 12H19",
  right: "M9 6L15 12 9 18",
  left: "M15 6L9 12 15 18",
  close: "M6 6L18 18 M6 18L18 6",
  arrow: "M5 19L19 5 M6 5H19V18",
  refresh: "M20 5V11H14 M19.4 11A8 8 0 1 0 20 14",
  eye: "M2 12C5 7 8 5 12 5S19 7 22 12C19 17 16 19 12 19S5 17 2 12Z M12 9A3 3 0 1 0 12 15 3 3 0 1 0 12 9Z",
  eyeOff: "M2 12C5 7 8 5 12 5S19 7 22 12C19 17 16 19 12 19S5 17 2 12Z M4 4L20 20",
};

export const icon = (name: keyof typeof ICONS, size = 20) =>
  svg("svg", {
    "aria-hidden": "true", width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
    "stroke-width": "1.9", "stroke-linejoin": "round", "stroke-linecap": "round",
  }, svg("path", { d: ICONS[name] }));

// --- The one dialog: a sheet on phones, a window on larger screens ---

const modal = $<HTMLDialogElement>("modal");
const notice = $("notice"); // lives inside an open sheet, which would otherwise cover it
let afterClose: (() => void) | null = null;

export function openSheet(title: string, ...content: Child[]) {
  const replaced = afterClose; // opening a sheet over another one also ends that one
  afterClose = null;
  modal.replaceChildren(
    h("div", { class: "between" },
      h("h2", { id: "modal-title" }, title),
      h("button", { class: "close", type: "button", "aria-label": "Close", onclick: closeSheet }, icon("close"))),
    ...content.filter((child): child is Node | string => Boolean(child)),
    notice,
  );
  if (!modal.open) modal.showModal();
  modal.focus(); // the sheet itself, so that Safari does not outline its first button
  modal.scrollTop = 0;
  replaced?.();
}

export const closeSheet = () => modal.close();

/** Runs once when the current sheet closes in any way, including Escape, or is replaced. */
export const whenSheetCloses = (action: () => void) => { afterClose = action; };

modal.addEventListener("close", () => {
  if (modal.open) return; // another sheet opened before this event arrived
  document.body.append(notice);
  modal.replaceChildren(); // nothing financial stays in a hidden element
  const action = afterClose;
  afterClose = null;
  action?.();
});

let timer: ReturnType<typeof setTimeout> | undefined;
export function notify(text: string, duration = 2300) {
  if (!modal.open) document.body.append(notice);
  notice.textContent = text;
  clearTimeout(timer);
  timer = setTimeout(() => notice.replaceChildren(), duration);
}

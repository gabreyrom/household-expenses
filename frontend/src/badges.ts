import { h, svg } from "./dom.ts";

// Appearance only, copied from the approved design. Any other merchant gets a
// gray badge with its first two letters.
const BADGES: Record<string, [text: string, background: string, color: string]> = {
  "Trader Joe's": ["TJ", "#f8f2ed", "#ae292d"],
  "Whole Foods": ["WF", "#225948", "#fff"],
  Target: ["", "#fff", "#ce2531"],
  Costco: ["CO", "#e8edf3", "#234d82"],
  Wegmans: ["W", "#503124", "#ffffee"],
  FreshDirect: ["FD", "#224a42", "#fff"],
};

export function badge(merchant: string) {
  const [text, background, color] =
    BADGES[merchant] ?? [[...merchant].slice(0, 2).join("").toUpperCase(), "#3a3b40", "#fff"];
  const target = () => svg("svg", { width: 26, height: 26, viewBox: "0 0 26 26" },
    svg("circle", { cx: 13, cy: 13, r: 10, fill: "none", stroke: "currentColor", "stroke-width": 4 }),
    svg("circle", { cx: 13, cy: 13, r: 4, fill: "currentColor" }));
  const element = h("span", { class: "badge", "aria-hidden": "true" }, text || target());
  element.style.background = background;
  element.style.color = color;
  return element;
}

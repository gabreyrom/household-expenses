// The only list of merchants, shared by the API and the frontend: it imports
// nothing. To add one, add a line here. No database change is needed.
//
// Aliases are complete names, compared exactly after ignoring case, apostrophes
// and extra spaces. "Target Optical" is therefore never merged into "Target".
const KNOWN_MERCHANTS: { name: string; aliases?: string[] }[] = [
  { name: "Trader Joe's" },
  { name: "Whole Foods", aliases: ["Whole Foods Market"] },
  { name: "Target" },
  { name: "CVS", aliases: ["CVS Pharmacy"] },
  { name: "Duane Reade" },
];

/** The menu, in order. OTHER follows it and asks for a name; it is never stored itself. */
export const MERCHANT_NAMES = KNOWN_MERCHANTS.map(({ name }) => name);
export const OTHER = "Other";

const APOSTROPHES = /['’‘ʼ′´`＇]/g;
const cleanSpaces = (name: string) => name.trim().replace(/\s+/g, " ");

export const withoutApostrophes = (name: string) => name.replace(APOSTROPHES, "");

/** What two spellings of one name have in common. Only for comparing, never for display. */
export const merchantKey = (name: string) => withoutApostrophes(cleanSpaces(name)).toLowerCase();

const CANONICAL_NAMES = new Map(
  KNOWN_MERCHANTS.flatMap(({ name, aliases = [] }) =>
    [name, ...aliases].map((spelling) => [merchantKey(spelling), name])),
);

/** The canonical name of a known merchant; otherwise the same name with clean spaces. */
export const normalizeMerchant = (name: string) =>
  CANONICAL_NAMES.get(merchantKey(name)) ?? cleanSpaces(name);

export const isOther = (name: string) => merchantKey(name) === merchantKey(OTHER);

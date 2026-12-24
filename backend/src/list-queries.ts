import { z } from "zod";
import { newYorkMidnight, nextDay } from "./new-york-dates.ts";

const calendarDate = z.iso.date().refine((date) => date >= "1900-01-01" && date <= "2999-12-31");

export const userIdParameter = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .refine(Number.isSafeInteger);

// Shared by both lists. Dates are inclusive New York days, converted to the
// half-open UTC interval [start_date, end_date).
export const pageParameters = {
  start_date: calendarDate.transform(newYorkMidnight).optional(),
  end_date: calendarDate.transform((date) => newYorkMidnight(nextDay(date))).optional(),
  status: z.enum(["active", "deleted", "all"]).default("active"),
  limit: z.string().regex(/^([1-9]\d{0,2}|1000)$/).transform(Number).default(100),
  // "<date_timestamp>_<id>" of the last row already received.
  cursor: z
    .string()
    .transform((cursor) => {
      const split = cursor.indexOf("_");
      return [cursor.slice(0, split), cursor.slice(split + 1)];
    })
    .pipe(z.tuple([z.iso.datetime(), z.string().min(1)]))
    .optional(),
};

type Page = z.output<z.ZodObject<typeof pageParameters>>;

/** For use with .refine(): the first day must not be after the last day. */
export const datesInOrder = (page: Pick<Page, "start_date" | "end_date">) =>
  !page.start_date || !page.end_date || page.start_date < page.end_date;

/**
 * One page, newest first. The SQL is built only from text in our code; every
 * client value is bound. Filters whose value is undefined are skipped.
 */
export async function listPage<Row extends { date_timestamp: string }>(
  db: D1Database,
  source: { table: string; id: keyof Row & string; columns: string },
  page: Page,
  filters: [condition: string, value: string | number | undefined][],
) {
  const active: [string, ...(string | number)[]][] = [];
  for (const [condition, value] of [
    ["date_timestamp >= ?", page.start_date],
    ["date_timestamp < ?", page.end_date],
    ...filters,
  ] as typeof filters) {
    if (value !== undefined) active.push([condition, value]);
  }
  if (page.status !== "all") {
    active.push([page.status === "active" ? "deleted_at IS NULL" : "deleted_at IS NOT NULL"]);
  }
  if (page.cursor) active.push([`(date_timestamp, ${source.id}) < (?, ?)`, ...page.cursor]);

  const where = active.length > 0 ? `WHERE ${active.map(([sql]) => sql).join(" AND ")}` : "";
  const { results } = await db
    .prepare(
      `SELECT ${source.columns} FROM ${source.table} ${where}
       ORDER BY date_timestamp DESC, ${source.id} DESC LIMIT ?`,
    )
    // One extra row reveals whether another page exists.
    .bind(...active.flatMap(([, ...values]) => values), page.limit + 1)
    .all<Row>();

  const rows = results.slice(0, page.limit);
  const last = rows.at(-1);
  return {
    rows,
    next_cursor: results.length > page.limit && last ? `${last.date_timestamp}_${last[source.id]}` : null,
  };
}

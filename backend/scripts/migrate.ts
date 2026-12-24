// Checks that a D1 database has the expected schema, then applies migrations.
// Usage: node scripts/migrate.ts (--local | --remote) [--check] [--persist-to DIR]
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";

const BACKEND_DIR = join(import.meta.dirname, "..");
const DATABASE_DIR = join(BACKEND_DIR, "..", "database");
const MIGRATIONS_DIR = join(DATABASE_DIR, "migrations");
const DATABASE_NAME = "household-expenses-db";

export type SchemaObject = { type: string; name: string; sql: string | null };

export const SCHEMA_QUERY = "SELECT type, name, sql FROM sqlite_master";

// SQLite and Cloudflare bookkeeping, not part of our schema.
const isInternal = (name: string) =>
  name === "d1_migrations" || name.startsWith("sqlite_") || name.startsWith("_cf_");

// Definitions hold every column, type, key, NOT NULL, CHECK, UNIQUE and STRICT.
// Only whitespace is ignored, so any other difference stops the migration.
function definitions(objects: SchemaObject[]): Map<string, string> {
  return new Map(
    objects
      .filter(({ name }) => !isInternal(name))
      .map(({ type, name, sql }) => [
        `${type} ${name}`,
        (sql ?? "").replace(/\s+/g, " ").replace(/ ?([(),]) ?/g, "$1").trim(),
      ]),
  );
}

function schemaFrom(files: string[]): SchemaObject[] {
  const db = new DatabaseSync(":memory:");
  for (const file of files) db.exec(readFileSync(file, "utf8"));
  const objects = db.prepare(SCHEMA_QUERY).all() as SchemaObject[];
  db.close();
  return objects;
}

export const migrationFiles = () =>
  readdirSync(MIGRATIONS_DIR).filter((name) => name.endsWith(".sql")).sort();

/** Returns the reasons a database must not be migrated; empty means compatible. */
export function findProblems(objects: SchemaObject[], applied: string[]): string[] {
  const files = migrationFiles();
  if (applied.some((name, i) => name !== files[i])) {
    return [`Migration history does not match database/migrations: ${applied.join(", ")}`];
  }

  const actual = definitions(objects);
  if (applied.length === 0 && actual.size === 0) return []; // fresh database

  // Without history, an existing database must be exactly v1.0.
  const expected = definitions(schemaFrom(
    applied.length === 0
      ? [join(DATABASE_DIR, "schema.sql")]
      : applied.map((name) => join(MIGRATIONS_DIR, name)),
  ));

  const problems: string[] = [];
  for (const key of new Set([...expected.keys(), ...actual.keys()])) {
    const want = expected.get(key);
    const have = actual.get(key);
    if (have === undefined) problems.push(`Missing ${key}`);
    else if (want === undefined) problems.push(`Unexpected ${key}`);
    else if (want !== have) {
      problems.push(`Different ${key}\n    expected: ${want}\n    found:    ${have}`);
    }
  }
  return problems;
}

function main() {
  const { values } = parseArgs({
    options: {
      local: { type: "boolean", default: false },
      remote: { type: "boolean", default: false },
      check: { type: "boolean", default: false },
      "persist-to": { type: "string" },
    },
  });
  if (values.local === values.remote) throw new Error("Pass exactly one of --local or --remote.");

  const target = [values.local ? "--local" : "--remote"];
  if (values["persist-to"]) target.push("--persist-to", resolve(values["persist-to"]));
  const wrangler = (args: string[], stdout: "pipe" | "inherit") =>
    execFileSync(join(BACKEND_DIR, "node_modules/.bin/wrangler"), ["d1", ...args, ...target], {
      cwd: BACKEND_DIR,
      encoding: "utf8",
      stdio: ["inherit", stdout, "inherit"],
      env: { ...process.env, WRANGLER_HIDE_BANNER: "true" },
    });
  const query = (sql: string) =>
    JSON.parse(wrangler(["execute", DATABASE_NAME, "--json", "--command", sql], "pipe"))[0].results;

  const verify = () => {
    const objects: SchemaObject[] = query(SCHEMA_QUERY);
    const applied: string[] = objects.some(({ name }) => name === "d1_migrations")
      ? query("SELECT name FROM d1_migrations ORDER BY id").map((row: { name: string }) => row.name)
      : [];
    const problems = findProblems(objects, applied);
    if (problems.length > 0) {
      throw new Error(`Incompatible ${target[0]} database:\n  ${problems.join("\n  ")}`);
    }
    return applied;
  };

  const applied = verify();
  const pending = migrationFiles().slice(applied.length);
  console.log(`Schema is compatible. Pending migrations: ${pending.join(", ") || "none"}`);
  if (values.check || pending.length === 0) return;

  wrangler(["migrations", "apply", DATABASE_NAME], "inherit");
  const remaining = migrationFiles().length - verify().length;
  if (remaining > 0) throw new Error(`${remaining} migration(s) were not applied.`);
  console.log("Migrations applied and the resulting schema verified.");
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}

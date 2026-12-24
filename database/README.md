# Database

Cloudflare D1 (SQLite). Current schema version in code: **v1.1**.

| File | Purpose |
|---|---|
| `schema.sql` | Frozen v1.0 reference. The preflight compares databases without migration history against it. Do not edit. |
| `migrations/0001_schema_v1.0.sql` | Baseline: creates v1.0 on a fresh database, does nothing on an existing one. |
| `migrations/0002_soft_delete.sql` | v1.1: adds `deleted_at` and `deleted_by`. |

## Rules

- **Reads must exclude deleted transactions:** every list or total needs `WHERE deleted_at IS NULL`.
  Add an `active_transactions` view together with `GET /transactions`.
- Never physically delete a transaction. A late retry could then register it again.
- `deleted_at` and `deleted_by` are always both set or both `NULL`; a `CHECK` enforces this.

## Applying migrations

Run from `backend/`. Always use these commands instead of `wrangler d1 migrations apply`,
which skips the preflight. Migrate **before** deploying code that needs the new schema.

### Local

1. Stop `npm run dev`.
2. Back up. The copy must include the whole folder, because recent data may be in `-wal` files:
   ```sh
   cp -R .wrangler/state ~/household-local-backup
   ```
3. Check, then migrate:
   ```sh
   npm run db:check -- --local
   npm run db:migrate -- --local
   ```

To undo, stop the dev server, remove `.wrangler/state` and copy the backup back to that path.

### Remote

1. Back up. Keep the file outside the repository, because it contains household data:
   ```sh
   npx wrangler d1 export household-expenses-db --remote --output "$HOME/household-remote-backup.sql"
   npx wrangler d1 time-travel info household-expenses-db
   ```
   Save the bookmark that the second command prints.
2. Check, then migrate:
   ```sh
   npm run db:check -- --remote
   npm run db:migrate -- --remote
   ```

To undo, use the saved bookmark. **This also discards everything written after it.** Bookmarks
expire after 7 days on the free plan and 30 days on the paid plan.
```sh
npx wrangler d1 time-travel restore household-expenses-db --bookmark <BOOKMARK>
```

## The preflight

`backend/scripts/migrate.ts` builds the expected schema in memory from these SQL files and compares
every table, index, view and trigger definition with the real database. It then allows only:

- an empty database;
- a database without history that is exactly v1.0;
- a database whose history and schema match the migration files.

Anything else stops before any change. Only whitespace is ignored, so harmless differences such as
quoted names also stop it. Do not work around a failure: compare the printed definitions, find out
why they differ, and write a specific fix. After migrating, the same check verifies the result.

## Adding a migration

1. Add the next numbered file, such as `0003_description.sql`. Never edit or rename an applied file.
2. Prefer additive changes that the deployed code can ignore. Remove old columns in a later release.
3. Run `npm test`. Add a test that upgrades a populated database if existing rows are affected.
4. Apply locally, then remotely, then deploy the code.

# Database

Cloudflare D1 (SQLite). Current schema version in code: **v1.4**.

| File | Purpose |
|---|---|
| `schema.sql` | Frozen v1.0 reference. The preflight compares databases without migration history against it. Do not edit. |
| `migrations/0001_schema_v1.0.sql` | Baseline: creates v1.0 on a fresh database, does nothing on an existing one. |
| `migrations/0002_soft_delete.sql` | v1.1: adds `deleted_at` and `deleted_by`. |
| `migrations/0003_shared_finances.sql` | v1.2: adds `transactions.paid_by` and the `settlements` table. |
| `migrations/0004_authentication.sql` | v1.3: adds `credentials` and `sessions`. |
| `migrations/0005_splits_and_push.sql` | v1.4: adds `transactions.user_1_percent` and `push_subscriptions`. |

## Tables

- **`users`**: exactly user 1 (Gabriel) and user 2 (Conner). Financial endpoints refuse to run otherwise.
- **`transactions`**: `user_id` registered the expense; `paid_by` paid for it. Negative amounts are refunds.
  `user_1_percent` is user 1's part, whoever paid; user 2 has the rest. 50 is the default.
- **`settlements`**: payments between the two people, made outside the application.
  `date_timestamp` is when the payment happened; `created_at` is when it was registered.
- **`credentials`**: one login per person, plus the hash of their Shortcut token. Only change it with
  `npm run credentials`, described in [security.md](../docs/security.md).
- **`sessions`**: logged-in devices, by hash of the session token. Rows may be deleted at any time.
- **`push_subscriptions`**: devices that receive notifications. Rows may be deleted at any time; that
  device then has to turn notifications on again.

Money is integer cents. Times are UTC text such as `2026-12-23T22:30:00.000Z`, so text order is time order.

## Rules

- **Reads must exclude deleted transactions:** every total needs `WHERE deleted_at IS NULL`.
  Lists go through `listPage()` in `backend/src/list-queries.ts`, which defaults to active rows.
- Balances are always calculated from these tables and never stored. The only definition is
  `BALANCES_CTE` in `backend/src/balances.ts`.
- Never physically delete a transaction or settlement. A late retry could then register it again.
- `deleted_at` and `deleted_by` are always both set or both `NULL`; a `CHECK` enforces this.

## Applying migrations

Run from `backend/`. Always use these commands instead of `wrangler d1 migrations apply`,
which skips the preflight. Migrate **before** deploying code that needs the new schema.

### Notes for v1.4

- `0005` only adds a column with a default and an empty table. No existing value changes, and every
  balance stays the same. v1.3 code works on a v1.4 database, so there is no rush between migrating
  and deploying. **v1.4 code on a v1.3 database fails**, so migrate first.
- Do not go back to v1.3 code after someone has saved a split: it would calculate every balance as 50/50.

### Notes for v1.3

- `0004` only adds two empty tables. v1.2 code works on a v1.3 database, so there is no rush between
  migrating and deploying. v1.3 code on a v1.2 database denies everything except `GET /health`.
- Undoing a deployment does not require undoing the migration.

### Notes for v1.2

- SQLite cannot add a required foreign key column, so `0003` rebuilds `transactions`: create a new
  table, copy every row, drop the old one, rename. If any step fails, the whole file is rolled back.
- Existing expenses get `paid_by = user_id`. Correct any that someone else paid with
  `PATCH /transactions/:id`.
- **v1.1 code cannot register transactions on a v1.2 database, and v1.2 code cannot use a v1.1
  database.** Deploy the new code immediately after migrating the remote database, ideally before
  authentication goes live, while every write is still rejected anyway.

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

1. Add the next numbered file, such as `0006_description.sql`. Never edit or rename an applied file.
2. Prefer additive changes that the deployed code can ignore. Remove old columns in a later release.
3. Run `npm test`. Add a test that upgrades a populated database if existing rows are affected.
4. Apply locally, then remotely, then deploy the code.

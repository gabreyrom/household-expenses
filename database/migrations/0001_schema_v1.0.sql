-- Baseline: identical to database/schema.sql (v1.0).
-- IF NOT EXISTS lets databases that predate migrations adopt this history.
-- Apply with `npm run db:migrate`, which first verifies existing tables.

CREATE TABLE IF NOT EXISTS users (
    user_id INTEGER PRIMARY KEY,
    user_name TEXT NOT NULL UNIQUE
) STRICT;

CREATE TABLE IF NOT EXISTS transactions (
    transaction_id TEXT PRIMARY KEY NOT NULL,
    date_timestamp TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(user_id),
    merchant TEXT NOT NULL CHECK (length(trim(merchant)) > 0),
    amount_cents INTEGER NOT NULL
) STRICT;

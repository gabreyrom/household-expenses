-- Household Expenses
-- Database Schema v1.0

CREATE TABLE users (
    user_id INTEGER PRIMARY KEY,
    user_name TEXT NOT NULL UNIQUE
) STRICT;

CREATE TABLE transactions (
    transaction_id TEXT PRIMARY KEY NOT NULL,
    date_timestamp TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(user_id),
    merchant TEXT NOT NULL CHECK (length(trim(merchant)) > 0),
    amount_cents INTEGER NOT NULL
) STRICT;

-- Database Schema v1.2: who paid for each expense, and settlements.
--
-- SQLite cannot add a NOT NULL foreign key column to an existing table, so
-- transactions is rebuilt: create the new table, copy, drop the old, rename.
-- Existing expenses are assumed to have been paid by whoever registered them.

CREATE TABLE transactions_new (
    transaction_id TEXT PRIMARY KEY NOT NULL,
    date_timestamp TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(user_id),
    paid_by INTEGER NOT NULL REFERENCES users(user_id),
    merchant TEXT NOT NULL CHECK (length(trim(merchant)) > 0),
    amount_cents INTEGER NOT NULL,
    deleted_at TEXT,
    deleted_by INTEGER REFERENCES users(user_id),
    CHECK ((deleted_at IS NULL) = (deleted_by IS NULL))
) STRICT;

INSERT INTO transactions_new
    (transaction_id, date_timestamp, user_id, paid_by, merchant, amount_cents, deleted_at, deleted_by)
SELECT transaction_id, date_timestamp, user_id, user_id, merchant, amount_cents, deleted_at, deleted_by
FROM transactions;

DROP TABLE transactions;

ALTER TABLE transactions_new RENAME TO transactions;

-- date_timestamp is when the payment happened; created_at is when it was registered.
CREATE TABLE settlements (
    settlement_id TEXT PRIMARY KEY NOT NULL,
    date_timestamp TEXT NOT NULL,
    from_user_id INTEGER NOT NULL REFERENCES users(user_id),
    to_user_id INTEGER NOT NULL REFERENCES users(user_id),
    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
    payment_method TEXT NOT NULL
        CHECK (payment_method IN ('cash', 'zelle', 'venmo', 'bank_transfer', 'other')),
    created_by INTEGER NOT NULL REFERENCES users(user_id),
    created_at TEXT NOT NULL,
    deleted_at TEXT,
    deleted_by INTEGER REFERENCES users(user_id),
    CHECK (from_user_id != to_user_id),
    CHECK ((deleted_at IS NULL) = (deleted_by IS NULL))
) STRICT;

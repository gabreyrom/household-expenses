-- Database Schema v1.1: soft deletion.
-- The CHECK keeps both columns populated or both NULL.

ALTER TABLE transactions ADD COLUMN deleted_at TEXT;

ALTER TABLE transactions ADD COLUMN deleted_by INTEGER REFERENCES users(user_id)
    CHECK ((deleted_at IS NULL) = (deleted_by IS NULL));

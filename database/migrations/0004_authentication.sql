-- Database Schema v1.3: dashboard credentials, Shortcut tokens and sessions.
--
-- Only adds tables. No password, token or derived credential is ever stored:
-- every value here is a random salt or a one-way hash, as lowercase hex.

-- One row per person. locked_until is the time before which no login attempt is
-- accepted; it is also set, to the attempt time, by failures that do not lock.
CREATE TABLE credentials (
    user_id INTEGER PRIMARY KEY REFERENCES users(user_id),
    username TEXT NOT NULL UNIQUE
        CHECK (length(username) BETWEEN 3 AND 32 AND username NOT GLOB '*[^a-z0-9._-]*'),
    password_salt TEXT NOT NULL
        CHECK (length(password_salt) = 32 AND password_salt NOT GLOB '*[^0-9a-f]*'),
    password_verifier TEXT NOT NULL
        CHECK (length(password_verifier) = 64 AND password_verifier NOT GLOB '*[^0-9a-f]*'),
    failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
    locked_until TEXT,
    shortcut_token_hash TEXT UNIQUE
        CHECK (length(shortcut_token_hash) = 64 AND shortcut_token_hash NOT GLOB '*[^0-9a-f]*')
) STRICT;

CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY NOT NULL
        CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
    user_id INTEGER NOT NULL REFERENCES credentials(user_id),
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    CHECK (last_seen_at >= created_at)
) STRICT;

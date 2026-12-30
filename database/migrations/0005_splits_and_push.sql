-- Database Schema v1.4: custom splits and push notifications.
--
-- Only additive. Existing transactions keep the 50/50 split they already had.

-- User 1's part of the transaction. User 2 has the rest, whoever paid.
ALTER TABLE transactions ADD COLUMN user_1_percent INTEGER NOT NULL DEFAULT 50
    CHECK (user_1_percent BETWEEN 0 AND 100 AND user_1_percent % 5 = 0);

-- One row per device that asked for notifications. session_hash is the session
-- that last used it, so signing out can remove it. It is not a foreign key: a
-- session that merely expires must not turn notifications off.
CREATE TABLE push_subscriptions (
    endpoint TEXT PRIMARY KEY NOT NULL CHECK (endpoint GLOB 'https://*'),
    user_id INTEGER NOT NULL REFERENCES users(user_id),
    session_hash TEXT NOT NULL
        CHECK (length(session_hash) = 64 AND session_hash NOT GLOB '*[^0-9a-f]*'),
    p256dh TEXT NOT NULL CHECK (length(p256dh) = 87),
    auth TEXT NOT NULL CHECK (length(auth) = 22),
    created_at TEXT NOT NULL
) STRICT;

# Security

How people and Shortcuts are authenticated, how to manage credentials, and the rules the future
frontend must follow. This file is public: never add real usernames, tokens, secrets or addresses.

## Overview

| | Dashboard | Apple Shortcut |
|---|---|---|
| Credential | Session cookie, after username and password | `Authorization: Bearer hhx_...` |
| Can use | Every endpoint except `POST /transactions/prepare` | `POST /transactions/prepare` and `POST /transactions` only |
| Stored in D1 | HMAC of the derived password, SHA-256 of the session token | SHA-256 of the token |
| Ends | Logout, 24 hours unused, 7 days in total, password reset | Rotation or revocation |

`backend/src/authenticate.ts` runs before every route. Anything it does not recognize is denied,
including unknown paths. Identity never comes from a header, query or body.

A Shortcut registers an expense with two requests: `prepare` returns a random ID and the current time,
and `POST /transactions` saves the expense. Both need the token. `prepare` reads and writes no financial
data and reserves nothing. The ID is not a credential: knowing it grants no access. See
[api.md](api.md#post-transactionsprepare) for the workflow, retries and the duplicate limitation.

## Passwords

Workers Free allows 10 ms of CPU per request, far less than secure password hashing needs. The
browser therefore does the slow part, at full strength:

1. `POST /auth/login/start` returns the account's random salt. Unknown usernames get a stable fake one.
2. The browser runs `derivePasswordKey()` from `backend/src/password-key.ts`:
   PBKDF2-HMAC-SHA256, 600,000 iterations.
3. `POST /auth/login` receives the result, never the password.
4. The Worker calculates HMAC-SHA256 of it with `PASSWORD_HMAC_KEY` and compares in constant time.

The derived key **works like the password** for this application. Never store, log or display it.
Someone with a copy of the database cannot test guesses without `PASSWORD_HMAC_KEY`, and with it
still needs 600,000 iterations per guess.

## Worker secrets

| Secret | Purpose | If changed |
|---|---|---|
| `PASSWORD_HMAC_KEY` | Password verifiers | **Both passwords stop working and must be set again.** Sessions and Shortcut tokens continue |
| `LOGIN_SALT_KEY` | Fake salts for unknown usernames | Nothing visible |
| `VAPID_KEYS` | Identifies this server to push services | Notifications stop until each device turns them off and on again |

The first two are 64 lowercase hexadecimal characters. Use different values, and different ones for local and
production. Without them, login returns 500, while sessions and Shortcuts keep working.
Without `VAPID_KEYS`, only notifications stop.

Generate one with `openssl rand -hex 32`. Cloudflare never shows a saved secret again, and
`set-password` needs `PASSWORD_HMAC_KEY`, so **keep it in a password manager**, never in a file in
this repository.

```sh
npx wrangler secret put PASSWORD_HMAC_KEY   # paste at the prompt, never as an argument
npx wrangler secret put LOGIN_SALT_KEY
node scripts/vapid-keys.ts | npx wrangler secret put VAPID_KEYS   # generated and saved without being displayed
```

`secret put` immediately redeploys the code that is currently live. For local development, put all
of them in `backend/.dev.vars`, which Git ignores:

```sh
printf "\nVAPID_KEYS=%s\n" "$(node scripts/vapid-keys.ts)" >> .dev.vars
```

## Managing credentials

Run from `backend/`, directly in a terminal. Always name the target.

```sh
npm run credentials -- set-password    --user 1 --local    # or --remote
npm run credentials -- new-token       --user 1 --remote
npm run credentials -- revoke-token    --user 1 --remote
npm run credentials -- revoke-sessions --user 1 --remote
```

- **`set-password`** creates the account or resets it: new salt, no lockout, all of that person's
  sessions and notifications ended. The Shortcut token is kept. Each person types their own password. Use 15 to 128
  characters, ideally from a password manager.
- **Usernames** must not contain a household member's name, because those are public here.
- **`new-token`** replaces the previous token immediately and shows the new one **once**. Paste it
  into the Shortcut's `Authorization` header as `Bearer <token>`, then clear the terminal.
- **Never share a Shortcut that contains a token.** The token is shared with it.

### Recovery

| Problem | Do this |
|---|---|
| Forgotten password or username, or locked out | `set-password` |
| Lost or stolen phone | `revoke-token`, `revoke-sessions`, then `new-token` for the new phone |
| Leaked token | `new-token` |
| Login fails right after `set-password` | The `PASSWORD_HMAC_KEY` entered was probably not the deployed one. Run it again |
| `PASSWORD_HMAC_KEY` lost or leaked | Set a new one, then `set-password` for both people |
| Copied database | `set-password` and `new-token` for both people. The financial data in it cannot be recalled |

There is no recovery inside the application. Access to the Cloudflare account is the root of trust,
so protect it, GitHub and the password manager with two-factor authentication.

## Sessions

- Random 256-bit token in a `__Host-session` cookie: `Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`.
- Limits are enforced by the server: 24 hours without activity, 7 days in total. Activity never
  extends the 7 days. It is saved at most once a minute, so the 24 hours can end up to one minute early.
- Expired sessions are rejected immediately and deleted at the next successful login.

## Notifications

- Only a dashboard session can add, check or remove a device. Shortcut tokens cannot.
- Messages are encrypted for one browser (RFC 8291), so Apple, Google or Mozilla cannot read them. They
  do learn when a message is sent. On the device, the text can appear on the lock screen.
- The Worker only contacts the push services listed in `backend/src/web-push.ts`, over HTTPS, and never
  follows a redirect. Each person has at most ten devices and 30 changes a minute.
- **Signing out** ends notifications on that device: the server deletes its row together with the
  session, and the browser drops its subscription. `revoke-sessions` and `set-password` end them on all
  of that person's devices. Another person signing in on the device ends them too.
- **A session that only expires does not end them.** Otherwise a day without opening the application
  would silently stop them. Anyone who gives a device away must sign out first.
- Subscription addresses and keys are never returned by the API or logged.

## Limits on guessing

- **Per account:** failures 5, 6, 7, 8 and 9+ lock password login for 1, 2, 4, 8 and 15 minutes. A
  success, or a day without failures, restarts the count. Sessions and Shortcuts are unaffected.
- **Per sender:** 20 login requests a minute, about 10 logins. Cloudflare counts approximately and
  separately in each location, so the per-account limit is the strict one.
- Wrong password, unknown username and locked account all return the same `LOGIN_FAILED`.

## Privacy

- Logs contain only a code, method and route pattern, such as `DATABASE_ERROR PATCH /transactions/:id`.
  Use `logFailure()`. Never log an error object, URL, header or body.
- Cloudflare invocation logs and preview URLs are disabled in `wrangler.jsonc`.
- Git ignores backups, databases, exports and credentials. Only `database/schema.sql` and
  `database/migrations/*.sql` are versioned SQL. Keep backups outside the repository anyway.

## Rules for the frontend

- Serve it from the same origin as the API. Never add CORS headers.
- Import `derivePasswordKey()` instead of rewriting it. Clear the password field after login, and keep
  neither the password nor the derived key in state, storage, URLs, analytics or error reports.
- Store nothing about authentication in `localStorage`, `sessionStorage` or IndexedDB. Use
  `GET /auth/me` to find out who is logged in.
- **No third-party scripts, fonts, styles or analytics**, above all on the login page: any script
  there could read the password.
- Never insert data as HTML. Merchant names are text written by users.
- Static files are served without running the Worker, so they need their own headers, in
  `frontend/public/_headers`:

```
/*
  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; manifest-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Strict-Transport-Security: max-age=15552000; includeSubDomains
```

- Do not name a page or file like an API path, such as `/transactions`.

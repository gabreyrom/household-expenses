# API

Requests and responses are JSON. Credentials, limits and frontend rules are explained in
[security.md](security.md).

| Endpoint | Shortcut | Dashboard | Purpose |
|---|---|---|---|
| `GET /health` | public | public | Database connectivity |
| `POST /auth/login/start` | public | public | Salt for deriving the password key |
| `POST /auth/login` | public | public | Start a session |
| `POST /auth/logout` | no | yes | End this session |
| `GET /auth/me` | no | yes | Who is logged in |
| `POST /transactions/prepare` | yes | no | Get an ID and time for a new transaction |
| `POST /transactions` | yes | yes | Register an expense or refund |
| `GET /transactions` | no | yes | List transactions |
| `PATCH /transactions/:id` | no | yes | Edit an active transaction |
| `PUT /transactions/:id/split` | no | yes | Change who bears how much |
| `DELETE /transactions/:id` | no | yes | Soft-delete |
| `POST /transactions/:id/restore` | no | yes | Restore |
| `GET /users` | no | yes | List household members |
| `POST /settlements` | no | yes | Record a payment between members |
| `GET /settlements` | no | yes | List settlements |
| `DELETE /settlements/:id` | no | yes | Soft-delete |
| `POST /settlements/:id/restore` | no | yes | Restore |
| `GET /balances` | no | yes | Who owes whom |
| `GET /push/key` | no | yes | Public key for subscribing a browser |
| `POST /push/subscriptions` | no | yes | Turn notifications on for this device |
| `POST /push/subscriptions/sync` | no | yes | Is this device on, for this person? |
| `DELETE /push/subscriptions` | no | yes | Turn notifications off for this device |

## Conventions

```json
{ "success": true, "data": {}, "message": "..." }
{ "success": false, "error": { "code": "INVALID_AMOUNT", "message": "..." } }
```

- **Amounts** are sent as decimal strings (`"84.50"`) and returned as integer cents (`8450`).
- **Times** are UTC. Input must end in `Z` and be at most five minutes in the future.
- **IDs** are UUID v4, created once per record and **reused on every retry**. The dashboard generates
  its own; Shortcuts get theirs from `POST /transactions/prepare`.
- `/health` is the only endpoint that does not use this envelope.

| Status | Codes |
|---|---|
| 400 | `INVALID_JSON`, `INVALID_REQUEST`, `UNEXPECTED_FIELD`, `INVALID_QUERY`, `EMPTY_UPDATE`, `SAME_USER`, `INVALID_DATE_RANGE`, or `INVALID_` plus the field name |
| 400 | `AMBIGUOUS_CREDENTIALS`: more than one credential was sent |
| 401 | `UNAUTHORIZED`; `LOGIN_FAILED` |
| 403 | `FORBIDDEN`; `CSRF_REJECTED`: not sent by the dashboard's own origin; `HTTPS_REQUIRED` |
| 413 | `BODY_TOO_LARGE`: over 1 KiB for `/auth/*`, 16 KiB elsewhere |
| 429 | `TOO_MANY_REQUESTS`: too many login or notification requests; wait a minute |
| 404 | `NOT_FOUND`, `TRANSACTION_NOT_FOUND`, `SETTLEMENT_NOT_FOUND` |
| 409 | `TRANSACTION_CONFLICT`, `TRANSACTION_DELETED`, `SETTLEMENT_CONFLICT`, `SETTLEMENT_DELETED`, `POTENTIAL_DUPLICATE_SETTLEMENT`, `OVERPAYMENT_CONFIRMATION_REQUIRED` |
| 500 | `INTERNAL_ERROR`, `AUTH_NOT_CONFIGURED`, `INVALID_HOUSEHOLD_CONFIGURATION` |
| 503 | `DATABASE_UNAVAILABLE`: temporary; retry with the same ID. `PUSH_NOT_CONFIGURED` |

## Authentication

Login takes two requests. Browsers add the headers that prove the same origin automatically.

```
POST /auth/login/start  { "username": "..." }
  -> data: { "salt": "<32 hex>", "iterations": 600000 }
POST /auth/login        { "username": "...", "password_key": "<64 hex>" }
  -> data: { "user_id": 1, "user_name": "...", "expires_at": "2026-12-31T12:00:00.000Z" }, plus the cookie
```

`password_key` is the result of `derivePasswordKey(password, data)` in `backend/src/password-key.ts`.
`GET /auth/me` returns the same data as login. `expires_at` is the 7-day limit; 24 hours without
activity end the session earlier. `POST /auth/logout` needs no body.

Shortcuts send `Authorization: Bearer <token>` and no cookie.

## Transactions

### `POST /transactions/prepare`

Only for Shortcuts, which cannot easily create these values themselves. Needs no body; one that is
sent is ignored. Returns 200:

```json
{
  "success": true,
  "data": {
    "transaction_id": "550e8400-e29b-41d4-a716-446655440000",
    "date_timestamp": "2026-12-25T02:30:00.000Z"
  },
  "message": "Transaction prepared"
}
```

Nothing is saved or reserved, so an unused result needs no cleanup and calling again is harmless.
The time is the server's, at the moment of this request.

**Shortcut workflow**, both requests with the same `Authorization` header:

1. `POST /transactions/prepare`, once per expense. Keep `transaction_id` and `date_timestamp`.
2. `POST /transactions` with those two values unchanged, plus `merchant`, `amount` and `paid_by`.
3. If the result of step 2 is uncertain (timeout, lost connection, 5xx), repeat **step 2 only**, with
   exactly the same values. 201 means it was saved now, 200 that it had already been saved.

**Limitation:** the ID is the only protection against duplicates. Running the Shortcut again from the
start prepares a new ID, so if the uncertain request had in fact been saved, the expense is registered
twice. The server cannot tell this apart from two real purchases. After an uncertain result that was
not retried, check the dashboard before starting over, and delete any duplicate there.

### `POST /transactions`

```json
{
  "transaction_id": "550e8400-e29b-41d4-a716-446655440000",
  "date_timestamp": "2026-12-23T22:30:00Z",
  "merchant": "Target",
  "amount": "84.50",
  "paid_by": 1
}
```

201 when created, 200 for an identical retry. The registering user comes from authentication.
A negative amount is a refund, attributed to `paid_by`.

A retry is compared with the transaction **as it is now**, so a late retry of an edited transaction
returns 409 and never overwrites the edit. A client must never answer a 409 by sending a new ID:
that would create a duplicate.

### Merchant names

Defined once in `backend/src/merchants.ts`, for the API and the dashboard. **Shortcuts should send
these names exactly:** `Trader Joe's`, `Whole Foods`, `Target`, `CVS`, `Duane Reade`.

- When saving, extra spaces are removed, and case and apostrophe variants of those names, plus
  `Whole Foods Market` and `CVS Pharmacy`, become the name above. Any other name is kept as written.
- `Other` is only a menu option of the dashboard. As a merchant it returns `INVALID_MERCHANT`.
- Variants count as the same merchant when a retry is compared and in the `merchant` filter.
- Rows saved before this rule are not rewritten. The API returns them as stored, so group them with
  `normalizeMerchant()`.

### `GET /transactions`

| Parameter | Meaning |
|---|---|
| `start_date`, `end_date` | `YYYY-MM-DD`, inclusive New York calendar days |
| `merchant` | Part of the name; ignores case for A–Z only |
| `user_id`, `paid_by` | Who registered it, who paid |
| `status` | `active` (default), `deleted`, `all` |
| `limit` | 1 to 1000, default 100 |
| `cursor` | `next_cursor` from the previous page |

Returns `data.transactions`, newest first, and `data.next_cursor`. For a complete dataset, repeat
with the same filters and `cursor` until `next_cursor` is `null`. Do not show totals before then.
Pages are not a frozen snapshot: remove repeated IDs, and reload after editing.

### `PATCH /transactions/:id`

Send any of `merchant`, `amount`, `date_timestamp`, `paid_by`. Returns the full transaction.
Deleted transactions must be restored first. If two people edit the same field, the last one wins.

### `PUT /transactions/:id/split`

```json
{ "user_1_percent": 70 }
```

Gabriel's percentage: a multiple of 5 from 0 to 100. Conner has the rest. Returns the full transaction.
New transactions are always 50/50; `POST` and `PATCH` do not accept this field. The percentages belong
to the people, so changing `paid_by` or `amount` keeps them. The last change wins.

### Delete and restore

Both return `transaction_id`, `deleted_at` and `deleted_by`, and can be repeated safely. Repeating
a deletion keeps the original time and user. Settlements work the same way.

## Settlements

A settlement records a payment already made elsewhere. **The application never moves money.**
To correct one, delete it and register a new one.

### `POST /settlements`

```json
{
  "settlement_id": "550e8400-e29b-41d4-a716-446655440000",
  "date_timestamp": "2026-12-24T18:00:00Z",
  "from_user_id": 2,
  "to_user_id": 1,
  "amount": "30.00",
  "payment_method": "cash"
}
```

`payment_method` is `cash`, `zelle`, `venmo`, `bank_transfer` or `other`.

Two situations return 409 and save nothing until the user confirms. Show the details, then resend
the **same request with the same ID** plus the confirmation. Both may be needed.

| Code | `error.details` | Add to the request |
|---|---|---|
| `POTENTIAL_DUPLICATE_SETTLEMENT` | `matching_settlements`, `overpayment` (or `null`) | `"confirmed_duplicate_ids"`: every ID in `matching_settlements` |
| `OVERPAYMENT_CONFIRMATION_REQUIRED` | `owed_cents`, `overpayment_cents` | `"confirmed_overpayment_cents"`: the `overpayment_cents` value |

- **Potential duplicate:** an active settlement with the same direction, amount and method was
  registered in the last five minutes.
- **Overpayment:** the amount exceeds what the sender owes now. The confirmation is a maximum.
- If another match appears or the overpayment grows before saving, the server asks again.

### `GET /settlements`

Accepts `start_date`, `end_date`, `status`, `limit` and `cursor` as above, plus `from_user_id`,
`to_user_id` and `payment_method`. Returns `data.settlements` and `data.next_cursor`.

## Balances

`GET /balances` uses all active transactions and settlements ever recorded, regardless of filters.

```json
{
  "total_expenses_cents": 30000,
  "equally_split_cents": 30000,
  "users": [
    { "user_id": 1, "expenses_paid_cents": 20000, "allocated_share_cents": 15000, "settlements_sent_cents": 0, "settlements_received_cents": 3000, "balance_cents": 2000 },
    { "user_id": 2, "expenses_paid_cents": 10000, "allocated_share_cents": 15000, "settlements_sent_cents": 3000, "settlements_received_cents": 0, "balance_cents": -2000 }
  ],
  "outstanding": { "from_user_id": 2, "to_user_id": 1, "amount_cents": 2000 }
}
```

`balance = expenses paid - allocated share + settlements sent - settlements received`

- Positive: this person is owed money. Negative: this person owes money. `outstanding` is `null`
  when both are zero.
- **Rounding, 50/50:** the cumulative net total of these transactions (`equally_split_cents`) is split once. Conner's share is half, truncated toward
  zero; Gabriel's is the rest, so he absorbs any odd cent. 10001 becomes 5001 and 5000; -101
  becomes -51 and -50.
- **Rounding, any other split:** each transaction is split on its own. Conner's share is truncated toward
  zero and Gabriel has the rest. `backend/src/split.ts` has this rule; the dashboard also uses it to show
  the shares of a single transaction, so odd cents of several 50/50 transactions can differ by a cent
  from the balance, as they always could.
- Refunds lower the total. Settlements never change it. Deleted records never count.

## Notifications

`POST /push/subscriptions` takes `endpoint` and `keys` (`p256dh`, `auth`) from the browser's
`PushSubscription`. The other two take `{ "endpoint": "..." }`, or `null` if the browser has none.
All answer `{ "enabled": true | false }`.

After a new expense, refund or settlement, or a real change of a split, the person who did **not** make
the request is notified on all their devices. A Shortcut counts as its owner. Retries, unchanged splits,
other edits, deletions and restorations notify nobody. A message is sent once, after the answer, and a
failure is only logged: it never affects the request and is not repeated.

## Rules for analytics

- `user_id` is who registered an expense, never who paid or owes.
- Refunds reduce spending, but are excluded from average purchase amount and shopping frequency.
- Group days and months by New York time, not by the UTC text.
- Use `GET /balances` for what is owed. The dashboard only calculates previews before a change, always
  labelled as estimates; `backend/test/estimate.test.ts` checks them against the real balance.

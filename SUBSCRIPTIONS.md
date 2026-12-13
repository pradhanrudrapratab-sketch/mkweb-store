# Subscriptions, membership payments, backup & restore (v0.3.0)

## How it fits together

```
MEMBERSHIP PAYMENTS   Main website -> MrKrishna Payment API (https://mrkrishna-payment-api-jatd.onrender.com) -> subscription activation
                      tables: membership_payments, subscriptions, trial_usage, subscription_audit
CHILD-PANEL PAYMENTS  Customer -> child panel -> Main /api/panel/payments -> Gmail/IMAP/FamPay (src/payments.js, unchanged)
                      table: transactions, processed_emails
```
The two systems share no tables, ids, states or code paths. The only link: `POST /api/panel/payments` now asks `gate(userId)` first.

## Rules implemented

* One ACTIVE subscription per account (partial unique index `sub_one_active`). Extra purchases are QUEUED and start the moment the previous plan ends,
  with their full duration (`computeSync` in `src/pure.js`, unit-tested).
* Trial: 14 days, once per account, forever (`trial_usage` primary key + unique Discord ID; independent of sessions, panels and subscriptions).
  Eligible = account never used a trial and never had any subscription (including admin-assigned ones).
* Subscriptions snapshot plan name / price / duration. Editing or deleting a plan never changes existing subscriptions or payments.
* Enforcement: `POST /api/panel/payments` returns HTTP 403 `{"error":"Your subscription has expired. Please renew your plan to continue.","code":"subscription_expired","message":"..."}`
  when the panel owner has no active plan. `/cheque`, `/payments/:id/start`, existing transactions and the Gmail polling are NOT blocked.
  Admin switch "Subscription enforcement" (Admin -> Subscriptions) can pause checks; default is ON.
* Admin removing the CURRENT plan: it ends now, the oldest queued plan starts immediately with its full duration (option: also clear the queue).
  Removing a queued plan cancels just that entry. "Replace current" ends the current plan and starts the new one now; the queue stays queued.

## Membership payment flow

1. `POST /api/subscription/purchase {planId}` - price is read from the database; server calls `GET /link?value=<price>`.
2. The response is validated (success, transaction id, `requested_amount` == plan price, `amount` within price..price+1.00, https links on `mrkrishna-payment-api*.onrender.com`) and stored.
3. Checkout page shows the payable amount, link, QR, transaction id, status button. The server also re-checks open orders every 20 s.
4. `GET /cheque?value=<tx>` must return `success:true`, `payment_confirmed:true`, `status:"PAID"`, the same `transaction_id`, and `amount` equal to the stored payable amount.
   Only then: stage 1 marks the payment PAID (row-locked), stage 2 creates the subscription (unique per payment). If stage 2 fails it is retried automatically - the customer never pays twice.

**Amount semantics.** The link example shows `requested_amount: 1` and `amount: 1.02`. This matches the panel gateway's own scheme (base price + a few paise so each order has a unique
payable amount). The code therefore treats `amount` as the amount the customer must pay and that `/cheque` must confirm, and treats `requested_amount` as the plan price.
This was inferred from your examples and your existing gateway code; the live gateway could not be called from the build environment. If `/cheque` reports the plan price instead of the payable amount,
payments will show status MISMATCH in Admin -> Payments (never activated) - tell me and it is a one-line change in `parseChequeResponse`.

## Backup & restore

* Admin -> Database -> **Download Database Backup**: `mk-backup-YYYYMMDD-HHMMSS.mkbackup.gz` (gzip JSON of EVERY table in the public schema, discovered at runtime).
* Encrypted columns (`payment_configs.app_password_enc`, `panels.secret_enc`, `panels.prev_secret_enc`) are exported exactly as stored (still AES-256-GCM encrypted). The ENC_KEY is never in the file.
* The file is signed (HMAC-SHA256 with a key derived from ENC_KEY). A modified file, or one made under a different ENC_KEY, is rejected.
* **Restore** is two steps: upload (validation only: format, size, signature, schema version, column compatibility, every encrypted value decrypts with the current ENC_KEY, older-than-current detection) then explicit confirmation by typing `RESTORE`
  (plus a checkbox and the stronger warning when the backup is older). The restore runs in ONE transaction while holding the only database connection (no concurrent writes), takes an in-memory safety copy first, verifies row counts before commit, and rolls back on any error.
* **Delete Database** is POST-only, requires typing `DELETE DATABASE`, is audit-logged, and also takes a safety copy. The default trial plan is re-created.
* Safety copies live in memory only (Render's disk is ephemeral) and are downloadable from the Database tab until the instance restarts.
* Restoring wipes sessions with the rest of the data: you will be signed out and must log in with Discord again.

### Key management checklist
1. In Render -> your service -> Environment, copy `ENC_KEY` to a password manager.
2. On a new service / after a rebuild, set the same `ENC_KEY` BEFORE the first start, then restore the latest backup.
3. If ENC_KEY is lost: the backup still verifies nothing (signature fails) and the encrypted Gmail passwords / panel secrets are unrecoverable by design. Panels must re-authorize and owners re-enter Gmail app passwords.

## Migrations
`src/migrations.js`: version 1 = original `schema.sql` (unchanged), version 2 = subscription tables. Applied once each, recorded in `schema_migrations`, safe on every startup, existing rows untouched.

## Deploy on Render
No new environment variables, no paid services, same `render.yaml`. Push, deploy, open `/admin` -> Subscriptions to create plans (a default 14-day trial plan is created automatically).
Because the free-tier database is temporary, download a backup after every important change and before every deploy.
The payment gateway is also a free Render service and may take ~50 s to wake up; the first purchase after idle can be slow (timeouts: 45 s link, 25 s status check).

## Tests
`npm install && npm test` - `test/pure.test.mjs` (no dependencies) and `test/integration.test.mjs` (real PGlite + Express + a mocked gateway).

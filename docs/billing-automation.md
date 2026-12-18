# Billing automation: operator guide and activation checklist

Companion to `docs/billing-automation-plan.md` (architecture and checklist).
Everything below describes the code on branch `feat/billing-automation`, which
builds on the site/portal/API split (`docs/architecture-split.md`).

## 1. What works today, without any credentials

| Feature | Where | Notes |
|---|---|---|
| Import eImmigration exports (CSV, XLSX) | Portal → Billing → Imports | Upload, column mapping with sample values, report type, report date, staged preview, approve, cancel, history, exceptions CSV. Mappings are remembered per column layout. |
| Reconciliation | server/billing/reconcile.js | Paid / partial / unpaid / overdue / void / needs review, in integer cents. Payment plans use the next installment's date. Missing invoices are never marked paid. Older reports never overwrite newer data. Re-importing a file changes nothing. |
| Invoice list and detail | Billing → Invoices | Search, status filters, "not in latest report" filter, payments, change history. |
| Overview | Billing → Overview | Verified outstanding, counts by status, upcoming payments, needs-attention list, last import. |
| Integrations status | Billing → Integrations | Cards never turn green on environment variables alone. |
| Roles | `server/auth/capabilities.js` | Every route needs a capability (`billing.import`, `.reminders`, `.configure`, …). `admin` (existing accounts, including office@camulaw.com) keeps everything; `billing_paralegal` does imports and reminders; `front_desk` reads payment status only. Change accounts with `server/scripts/staff.js`, never SQL: see docs/staff-accounts.md. |
| Retention | server/index.js | Raw uploaded files are deleted after `BILLING_UPLOAD_RETENTION_DAYS` (30). |

| Payment reminders (simulated) | Billing → Reminders | Rules (switched off by default) create **drafts** only; staff approve each one; a client on a payment plan is reminded of the next installment amount (never the whole balance), and gets no message if the report gives no installment amount; approved reminders go out inside sending hours; delivery and read receipts are tracked; pending reminders are cancelled automatically when a newer report shows payment, the due date moves, the invoice needs review or the client opts out. Sending goes to a simulator until Meta is set up. |
| WhatsApp contacts and consent | Billing → WhatsApp contacts | Number (with its country; nothing is assumed), time zone, language and first name per client; a STOP from a number shared by several clients stops messages to all of them; opt-in recorded with how the client agreed; a new number clears consent; a reply of only STOP/BAJA (and similar) opts the client out and cancels their pending reminders. |
| Numbers from the report | Billing → Imports | An optional phone column in the eImmigration export fills in each client's WhatsApp number. Ten digits are read as a US number; any other country needs + and its code; anything else is left out and flagged. A report only fills an empty number or replaces one an earlier report set: a number staff saved is never replaced. If a client's rows disagree on the number, none is saved. The preview counts each case. |
| Firm-wide consent | Billing → Reminders → Rules & templates | The firm takes WhatsApp consent on intake forms and payment plan agreements. With the firm policy on, every client with a number counts as having agreed and nothing is recorded per client; each draft keeps the stated basis ("Firm policy: …"). An opt-out always wins. Switching the policy off cancels the reminders that relied on it. Changed with `billing.configure`. |
| Start over | Billing → Reminders → Cancelled | One reminder per payment, due date and rule: a cancelled reminder blocks that payment and stage for good. "Start over" deletes cancelled reminders that never reached anyone (never marked sent, no send attempt except definite failures), records them in the activity log, then checks for due reminders so they are drafted again. Reminders that were sent or might have been (unknown) are kept. Changed with `billing.configure`. |
| Retry after fixing | Billing → Reminders → Delivery problems | A failure the portal judges retrying cannot fix (a template Meta does not have, a wrong number) shows no Retry. Once the cause is fixed outside the portal, for example the template approved or the sending number changed, "Retry after fixing" puts it back to approved after a confirmation. The activity log marks it as retried after a fix. Retries still stop after three attempts. Changed with `billing.configure`. |
| Both languages | Billing → Reminders → Rules & templates → Message language | Off by default. When on, every reminder goes to the client as two WhatsApp messages: Spanish first, then English, each with the due date written in its own language. Turning it on or off rewrites the drafts still waiting for approval; approved reminders go out as approved. If Spanish fails, English is not sent; if English fails after Spanish went out, a retry sends only English. Both language versions of each template must be approved in WhatsApp Manager. |
| Client replies | Billing → Reminders → Client replies | Replies from known clients wait for a person. |

## 2. Daily workflow for staff

1. In eImmigration, export the invoice report (all invoices with balances is
   best; an outstanding-only export also works but cannot confirm payments of
   invoices it leaves out).
2. Billing → Imports → drop the file.
3. Check each column against the sample values. Fix any wrong guess. Choose
   what the report contains and the date it was generated.
4. Preview. Review the "Problems" rows: skipped rows (errors), invoices
   needing review.
5. Approve. Download the exceptions CSV for anything to fix in eImmigration.
6. Billing → Reminders: approve the drafts the new report produced.

## 3. monday.com is not used

The eImmigration report is the only source of truth. Nothing reads from or
writes to monday.com: a client is reminded when the report shows an
outstanding invoice and the client has a WhatsApp number and consent, whether
or not they are on any monday.com board. The portal pages for client matching
and the board sync were removed in December 2026. The old link and sync
tables (`billing_client_links`, `billing_match_decisions`, `billing_sync_jobs`,
`billing_sync_items`) were left in the database untouched and are no longer
read. The `MONDAY_*` variables can be deleted from Railway.

## 3b. Activating WhatsApp sending

Needs: admin access to the firm's Meta Business account (Business Manager)
and the WhatsApp Business Account that holds the firm's number.

**Do not register the firm's existing number through the Cloud API
directly.** The firm already uses that number in the WhatsApp Business app;
registering it on the Cloud API the standard way moves it off the app.
Meta offers onboarding that keeps the Business app working alongside the
Cloud API ("coexistence"). Confirm in Meta Business Suite that the number is
eligible and follow that flow, or use a separate number for reminders. This
decision is the firm's, and it must be made before anything below.

1. In the Meta App Dashboard (the same app as the webhook): add the
   WhatsApp product, connect the WhatsApp Business Account, note the
   **Phone number ID** and **WhatsApp Business Account ID**.
2. Create a **system user** in Business Manager with access to the app and
   the WhatsApp account, and generate a permanent token with the
   `whatsapp_business_messaging` permission. Never use a personal or
   temporary token.
3. In WhatsApp Manager → Message templates, submit the templates from
   Billing → Reminders → Rules & templates, **word for word**, category
   **Utility**, in Spanish (`es`) and English (`en`, shown as "English",
   not "English (US)"), with the same
   placeholders in the same order. When Meta approves them, tick
   "Approved by Meta" in the portal. Edit the wording there first if the
   firm wants changes; Meta must approve the final text.
4. On the API service (Railway → Variables):
   - `WHATSAPP_PROVIDER=meta`
   - `WHATSAPP_ACCESS_TOKEN=<system user token>`
   - `WHATSAPP_PHONE_NUMBER_ID=<id>`
   - `WHATSAPP_REMINDERS_PHONE_NUMBER_ID=<id>` only if payment reminders
     should go out from a different number. It must be another number in
     the **same** WhatsApp Business Account (so the approved templates,
     the token and the webhook all carry over). Unset, reminders use
     `WHATSAPP_PHONE_NUMBER_ID`. Inbox replies always go out from the
     number the client last wrote to, because the 24-hour reply window
     belongs to that number. A new number can start at a lower daily
     sending limit; check it in WhatsApp Manager before switching on every
     rule.
   - `WHATSAPP_BUSINESS_ACCOUNT_ID=<id>`
   - `WHATSAPP_GRAPH_API_VERSION` only if the pinned default (`v26.0`) is retired
   - leave `WHATSAPP_SENDING_ENABLED` unset for now (it gates simulated
     sending too, so a demo needs it set deliberately)
   - `BILLING_SCHEDULER_ENABLED=true` only on the API service in Railway,
     never on a developer machine whose `.env` points at production
5. The webhook (already deployed, `docs/whatsapp-webhook.md`) must be
   subscribed to the `messages` field; that is how delivery receipts, replies
   and STOP opt-outs arrive.
6. Record a staff member's phone as a test "client" (with consent, or with the
   firm policy on), create a
   reminder for a synthetic invoice, approve it, set
   `WHATSAPP_SENDING_ENABLED=true`, send, and confirm it arrives and shows
   "Read". Then switch on the rules the firm wants.

Rollback: unset `WHATSAPP_SENDING_ENABLED` (approved reminders wait), or
`WHATSAPP_PROVIDER=mock`.

What happens on failure: a definite failure (wrong number, template not
approved) shows under Delivery problems and can be retried. If Meta does not
confirm whether a message went out (a timeout), the reminder is marked
"Unconfirmed" and is **never resent automatically**; staff check the WhatsApp
app and mark it "It arrived" or "It did not".

## 4. Activating the real eImmigration export

The column names the importer recognises are educated guesses
(`ALIASES_VERIFIED = false` in `server/billing/columnMapping.js`). Before
relying on imports:

1. Get one real export of each type the firm will use (see section 6).
2. Import each into a **staging** deployment or a local copy, never straight
   into production. Check every column mapping and every derived status
   against eImmigration's own screen for 10 or so invoices, including a paid
   one, a partial one, an overdue one, a voided one and one on a payment plan.
3. Add the real header names to `HEADER_ALIASES`, add a fixture with the real
   layout (with synthetic values only), set `ALIASES_VERIFIED = true`, and run
   the tests.

### The firm's monthly Payment Plan Report

The firm's "CML Payment Plan Report" (one row per payment plan) imports
exactly as exported. Its columns map on their own: Payment Due Date →
due date, Monthly Payment → next installment amount, Paid This Month →
paid this month, Balance Remaining → balance due.

- **"15th" is read as that day of the report's month**, so the report date
  must be entered in the preview. A day the month does not have (the 30th in
  February) becomes its last day. A full date in the column is used as it is.
- **A month already paid moves on.** When Paid This Month covers the Monthly
  Payment, the next installment is the same day next month (December's 15th
  becomes January 15). Without this, a client who already paid would get a
  "payment not received" reminder. Part of a month paid keeps this month's
  date and shows a warning on the row, because a reminder would still say the
  payment was not received.
- **Status is this month's status, not the invoice's.** In this report it
  describes the month (Completed, Paid, Partial, Pending, Outstanding). Read as
  invoice status, a client who paid this month would look paid in full with
  money still owed, so whenever a Paid This Month column is present the
  importer maps it to "Status this month" (`month_status`) instead. The sheet
  works it out with a formula, but staff sometimes type over it (a client who
  paid early shows $0 paid this month and is marked Paid). **When the Status
  and the figures disagree, the Status wins** and the row carries a warning
  saying both. A month marked Paid moves on like one whose figures cover it.
  "Completed" with money still owed is not trusted, and neither is a Status
  the importer cannot read: the row is warned and the figures decide.
- **Totals, notes and the status legend under the table are left out**: a row
  with no invoice ID, and no client ID or no amounts, is counted once in the
  preview instead of being listed as an error each month.
- Re-importing next month replaces the next installment date with the one
  the new report gives, even though the balance has moved.
- **Autopay decides which reminder a client gets.** The Autopay column is
  read as Yes or No (Sí also counts). Anything else is shown as a warning and
  the client is treated as not on autopay. Each WhatsApp rule says what a
  client on autopay gets (Billing → Reminders → Rules & templates): the same
  message, another template, or nothing. The "due soon" rules send
  `payment_autopay_reminder` (the firm's message 2, with no payment link);
  the overdue rules send everyone "payment not received", as the firm's own
  instructions do. A draft made before a client's autopay changed, or before
  a rule's autopay setting changed, is cancelled ("autopay changed") rather
  than sent with the wrong message. The next stage drafts the right one.
- **Status rules draft from the payment-plan report.** Four rules
  (`status_completed`, `status_paid`, `status_partial`, `status_outstanding`,
  seeded switched off) draft one message per client from where the latest
  monthly payment-plan report puts them, the day it is imported, not on a
  day counted from the due date. Only a report with "Paid This Month" and a
  due day ("15th") counts; the invoice keeps both (`paid_this_month_cents`,
  `month_due_date`). The status is read on the report's date
  (`reminders.js` `planStatus`): completed (no balance), paid (this month's
  installment paid in full), partial (part paid, due date passed), outstanding
  (nothing paid, due date passed); pending clients get nothing from these.
  When the report has a Status column, its status wins over the figures (see
  above). Messages: completed →
  `payment_plan_completed` (once per plan), paid → `payment_received`,
  partial → `payment_partial`, outstanding → `payment_overdue`, all with this
  month's installment date as the draft's due date, so a template's `{{1}}`
  is that date. One per status per installment (`<invoice>@YYYY-MM`). A
  client gets one "not received" per installment: an outstanding or partial
  message and the after_due WhatsApp rules skip each other ("covered by"),
  unless the first was cancelled; staff follow-ups are unaffected. A pending
  status message is cancelled when a newer report moves the client: settled
  when a "not received" client is now paid or completed, otherwise "status
  changed". Messages 3, 4 and 6 must be approved in WhatsApp Manager under
  those exact names (category Utility, `es` and `en`) before real sending.

## 5. Activating the eImmigration API (later)

The adapter boundary is `server/billing/providers/billing/index.js`. No
network calls exist. When the firm has API credentials and the Swagger
documentation:

1. Implement `fetchInvoices()` against the verified schema (read-only
   endpoints only; never `POST /InvoicePayment`).
2. Map fields into `NormalizedInvoice` / `NormalizedPayment`
   (`server/billing/model.js`).
3. Feed them to the same preview → approve pipeline with
   `source = 'eimmigration_api'`.
4. Verify pagination and incremental sync; compare a full API pull with a
   file import of the same day: every invoice should come back unchanged.
5. Set `EIMMIGRATION_API_BASE_URL`, `EIMMIGRATION_TENANT` and the credential
   variables on the API service only.

## 6. Questions for Juan and the paralegals

eImmigration exports
1. Which eImmigration report(s) do you use to see who owes what? Can you export
   one as CSV or Excel (with fake or redacted data if possible) so we can match
   its columns exactly?
2. Does the report include a client ID, an invoice number, the invoice total,
   amount paid and balance due on every row?
3. Does it list every invoice (including paid ones) or only open ones?
4. How are payment plans shown: next installment date and amount, or only a
   description?
5. How are voided invoices, credits, refunds and write-offs shown?
6. Is there a "generated on" date in the file, or should staff enter it?

Access
10. Who should be able to approve imports (admin) and who should only view
    (staff)? Which email addresses?

WhatsApp
11. Who has admin access to the firm's Meta Business account and the WhatsApp
    Business Account behind the office number?
12. Should reminders come from the existing office number (which needs Meta's
    coexistence onboarding so the WhatsApp Business app keeps working) or
    from a separate number?
13. How do clients currently agree to WhatsApp contact (intake form,
    verbally)? Is it written down anywhere we can point to?
14. Which reminders does the firm want (days before / after the due date),
    and in which hours may they go out?
15. Any changes to the example message wording (Spanish and English)?

Policy
16. Should an invoice count as overdue the day after its due date, or after a
    grace period?
17. How long should uploaded reports be kept? (Default: 30 days, then the file
    is deleted and only the record stays.)

## 7. Security notes

- Every billing route requires a signed-in portal session; changes require the
  `admin` role, checked on the server on every request.
- Uploads are capped at 15 MB, identified by content (not extension), parsed
  without executing anything, stored only in Postgres and never served back.
  Legacy .xls and PDF are refused. XLSX parsing caps decompressed size and
  entry count.
- Logs and audit events carry ids and counts, never client names, amounts or
  message text.
- Never upload real client exports to a local or staging database that is not
  as protected as production. Test fixtures in `server/fixtures/billing` are
  synthetic.

## 8. Tests

Reminder tests (engine, providers, webhook hook, and a 16-step end-to-end
flow: consent, drafts, approval gate, send, receipts, cancellation when a
newer report shows payment, STOP opt-out, definite vs unconfirmed failures,
the live-sending switch) run with the same command. `consentFlow.test.js`
covers numbers from the report and the firm-wide consent policy end to end.


```bash
cd server && npm test
```

Runs the parsers, mapping, normalisation, reconciliation and reminder engine.
The end-to-end flows (over the real HTTP API and Postgres) run when a test
database is given:

```bash
createdb camulaw_billing_test
cd server && TEST_DATABASE_URL=postgresql://localhost:5432/camulaw_billing_test npm test
```

It drops and rebuilds that database's schema; it refuses any database whose
name does not contain "test".

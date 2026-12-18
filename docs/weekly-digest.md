# Weekly digest

One email to Juan and to the office inbox (Yoletty) every Friday at 7:00 AM
New Orleans time, saying how the week went for new people reaching the firm:
website leads, first-time callers, new contacts by text, how the phones were
answered, and who is still waiting. Each of them gets the same email.

**Off until it is switched on.** Deploying this code sends nothing. It goes
out only when `WEEKLY_DIGEST_ENABLED` is exactly `true` on the API service.

Code: `server/digest/` (the figures, the email, the worker),
`server/routes/digest.js` (preview and test send),
`admin/src/modules/automation/DigestCard.vue` (the administrator's card).

## Why

Juan has no view of how leads are going without opening the portal and
adding things up himself. The digest gives him the week at a glance, beside
the week before, without a login. It reports on the firm, never on a person.

## Goals, and what it is not

- **Counts only.** No client's name, number, address or message is in the
  email. Detail is in the portal, behind a sign-in.
- **The portal's own words and rules.** Every phone figure is counted the
  way the Calls page counts it, under the same label, so Juan and the staff
  read the same numbers.
- **Not a staff scorecard.** Nothing is attributed to anyone.
- **Not a conversion report.** Retained is only ever set by hand and nothing
  the portal sees proves a signing; at a dozen leads a week a percentage
  jumps around. Counts are shown, beside last week and a four-week average.
- **A wrong number is worse than a missing one.** A figure the data cannot
  support is left out and the email says so, rather than shown as zero.

## What is in it

The week is seven whole days in New Orleans time: Friday 00:00 to the next
Friday 00:00. The email sent on Friday the 4th covers Friday the 27th
through Thursday the 3rd.

| Section | Figure | How it is counted |
|---|---|---|
| New people | Website leads | `submissions` created in the week, not Spam (status `closed`, or `spam_state = 'spam'`). Beside it: last week, and the average of the four weeks before. Split by form or chat, and by language |
| | First-time callers | Outside numbers with an incoming call in the week that was answered or proven not answered, that had never called or been called before the week, are not an existing billing client, not a website lead (those are counted as leads), and not a number or call staff marked as needing no callback. "Client" and "lead" as the portal knew them when the week ended, so a week's count does not shrink later |
| What they asked about | per consultation type | this week's website leads, by `consultation_type`, most first |
| Where they came from | per campaign | this week's website leads, by `utm_source`, `utm_medium` and `utm_campaign`: the six busiest by name (a tag is cut at 60 characters), the others as "Other campaigns", untagged leads as "No campaign link" |
| | New contacts by text | Numbers whose first contact with the firm was a text this week: nothing had passed between them and the firm by text before it, they had never called or been called before it, and they are not a billing client or a website lead (as the portal knew them when the week ended). The mirror of first-time callers: someone who texted before calling is counted here and not there, and the other way round, so nobody is in two figures. Beside it: last week, and the average of the four weeks before |
| Phones, office hours | Answered | incoming outside calls in office hours classified `answered` |
| | Not answered | `summarizeMissed`: proven not answered by anyone (not answered, caller hung up, voicemail), not marked "No callback needed". A call that never rang (it ended at the phone system before any phone was offered it) is not in this figure |
| | Not called back | `summarizeMissed().notReturned`: of those, nobody has called the number since, the caller has not got through since, and nobody marked it handled |
| | After hours | incoming outside calls outside office hours, and how many left a voicemail |
| Text messages | Texts received | texts people sent the firm in the week (`sms_messages`, the portal's inbox), and how many numbers they came from. Not counted: STOP, START and HELP replies, short codes, a number kept out of the portal (a colleague's phone), a number marked in Calls as needing no callback |
| Follow-up | This week's leads now | this week's website leads by their current status |
| | Waiting now | website leads still New after two office days (last 90 days); callers in Needs attention (`callKpis().needsAttention`) |
| Last four weeks | per week | website leads, first-time callers, answered, not answered |

Left out on purpose:

- **Calls with no outcome recorded by RingCentral** ("Not confirmed" on a
  call's details). They are in none of the portal's counts, so they are in
  none of the digest's, without a footnote. Because of them, and of calls
  ended by the phone system, no "incoming total" is shown: answered and not
  answered would not add up to it.
- **Time to first contact.** The portal sees a reply sent from it and a
  connected call. It does not see the office's usual reply, an email from the
  office inbox, so the figure would understate the staff's work.
- **WhatsApp.** The number is not on the Cloud API yet; nothing arrives.
- **Payments.** A different subject.

Figures that are held back when the data cannot support them:

- **First-time callers** needs a call history. It is shown for a week only
  when the call log reaches back at least 30 days before that week began.
- **Text figures** are in the digest only once the portal reads texts into
  its inbox (`SMS_INBOX_ENABLED`); until then the email says nothing about
  them. After that they are shown for a week only when texts have been read
  since the week ended (and, for the latest week, in the last 24 hours), the
  last read was not cut off, and the texts kept reach back to the week's
  first day. The inbox holds the 90 days before it first copied texts in.
  **New contacts by text** also needs 30 days of texts before the week, and
  a call log that can say who had called before.
- **Phones** are shown for a week only when the call import has succeeded
  since that week ended, its last run was not cut off before reading
  everything, and the call log reaches back to its first day; for
  the latest week the import must also have succeeded in the last 24 hours.
  Otherwise the section says the call log is out of date, and "Needs
  attention" is left out with it.

## How it looks

Cards on a tinted ground, after the portal's Results page, in the Classic
theme's colours. Code: `server/digest/email.js` (the HTML) and
`server/digest/charts.js` (the charts).

- **Headline cards**: each figure large, the change against last week, and
  last week and the four-week average in words. Three across in the 600px
  email, one per row on a phone.
- **Every figure is text.** The bar lists (what they asked about, where they
  came from) and the phones bar are built in HTML, so they read with
  pictures switched off, are found by search and stay sharp on a phone.
- **Only the four-week charts are pictures.** Gmail, the firm's mail, shows
  no SVG, so each chart is drawn as SVG and rendered to a PNG on the server
  (`@resvg/resvg-js`, a native module), attached inline and shown by `cid:`.
  Each picture's alt text carries its four figures. Each chart is 248px wide:
  two to a row on a computer, one per row on a phone at about its drawn size.
  A full-width chart would shrink to about half on a phone, labels and all.
- **Font**: the charts use Inter, bundled in `server/digest/fonts` (static
  Regular and SemiBold made from Google Fonts' Inter, Latin only, SIL Open
  Font License in `OFL.txt` beside them). The server has no fonts of its own,
  and without one the charts would have no labels.
- **If the native module cannot load**, the four weeks are a table instead
  and the digest still goes out.
- **Dark mode**: a mail app that darkens the email leaves the chart pictures
  light; each is drawn as its own rounded panel so that reads as intended.
- **The plain-text version** is unchanged.
- **Preview** shows the HTML with the pictures written in as `data:` URLs,
  since a page cannot show `cid:` pictures.

## How it is sent

- **When.** A timer in `index.js` runs every five minutes. The digest is due
  from Friday 7:00 AM New Orleans time (7:00 on the wall clock all year, so
  CST in winter and CDT in summer) and for 24 hours after. A server that was
  down at 7:00 sends when it comes back that day; after 24 hours the week is
  skipped rather than sent late.
- **Once.** `weekly_digests` has one row per week and recipient. The row is
  claimed before the email is sent, so two instances, a restart or a retry
  send one email. The send carries a Resend idempotency key for the week and
  recipient, so a retry after a lost answer cannot produce a second. If the
  figures moved between the two attempts Resend refuses the changed email
  under that key; on a second or later attempt that refusal is read as "the
  first one went out". The recipient is part of the key so a development
  machine's send to its own test address never uses up the week for Juan.
- **Retries.** A transient failure is tried again on a later run, up to five
  attempts. A refusal (a bad address, an unverified domain) fails at once.
- **To whom.** `juan@camulaw.com` and `office@camulaw.com` (Yoletty), unless
  `WEEKLY_DIGEST_TO` lists other addresses, separated by commas. Each gets
  their own copy of the same email, built once per run, and each is recorded
  on their own: one address failing never holds up another, only the failed
  one is tried again, and someone added on a Friday afternoon gets theirs
  without anyone else getting a second. Anything in the variable that is not
  an address is dropped; if nothing in it is an address, nobody gets it.
  From the firm's notification address, like the reminder emails.
- **Outside production nothing is sent** unless the recipient is listed in
  `REMINDER_EMAIL_ALLOWLIST` (development: `tech@camulaw.com` only). When
  that list is set it limits production too. A week that could not be sent
  for that reason is not used up: it goes out as soon as it can, within the
  24 hours.
- **Activity log.** Each send, and each failure that will not be tried
  again, is a line by "The portal itself". A failure that a later attempt
  put right is not.

## The administrator's card

Integrations → Automation → **Weekly digest**. Administrators only.

- Whether it is on, who it goes to, when the next one is due, and what
  happened to the last one.
- **Preview**: the latest finished week's email as it would go out now,
  built from the live figures, shown on the page. Nothing is sent.
- **Send a test to me**: the same email, marked `[TEST]`, to the signed-in
  administrator's own address. It does not count as the week's digest.

Preview and test work with the switch off, so the numbers can be read
against the portal before Juan ever receives one.

## Switching it on

1. Deploy. Open Integrations → Automation → Weekly digest and press
   **Preview**. Compare the figures with Calls and Messages.
2. **Send a test to me**, and read it in a mail client.
3. Set `WEEKLY_DIGEST_ENABLED=true` on the API service. Set
   `WEEKLY_DIGEST_TO` only if it should go to someone other than Juan and
   the office inbox.

**Switching it on between Friday 7:00 AM and Saturday 7:00 AM sends that
week's digest at once**, within five minutes: the week is still due. To
start with the following Friday instead, switch it on from Saturday morning
onwards.

To stop it: set the variable back to `false`.

## Approaches considered

1. **Its own module, timer and table** (chosen). Independent of the
   automation worker, so it can be on while every other automation is off,
   and a failure in one never touches the other.
2. **A job in the automation queue.** Reuses the queue's retries, but ties
   the digest to `AUTOMATION_ENABLED`, which is off, and to the worker's
   test-recipient rules, which are about messages to clients.
3. **A scheduled request from outside** (a Railway cron hitting an
   endpoint). One more thing to configure and secure, and nothing in the
   portal would show whether it ran.

## Database

Additive (`server/db/digestSchema.js`): one new table, `weekly_digests`.
Nothing else changes.

## Tests

`server/digest/digest.unit.test.js` (the week's boundaries across both
clock changes, the email's wording, escaping, who may receive it) and
`server/digest.test.js`, over a real Postgres with synthetic people and
555-01xx numbers: each figure against seeded leads and calls, what is held
back, sent once by several instances, retried, given up on, and the
administrator's routes. `admin/test/digest.test.js` for the card's wording.
Each rule was broken on purpose once to confirm a test goes red for it.

# Results

The Results page (`/results`, administrators only: `results.view`) shows what
the portal did on its own, the staff time that saved, and how each figure
compares with the period before. The same overview is the administrator's
Home; everyone else's Home is unchanged.

Code: `server/results/figures.js` (every count), `server/routes/results.js`
(`GET /api/results`, `PUT /api/results/settings`), `admin/src/modules/results/`.
Tests: `server/results.test.js`, `admin/test/results.test.js`.

## The period and what it is compared with

Firm calendar days (America/Chicago), both ends included, cut at now.

- A whole month is compared with the whole month before (November with all of
  October, though October is a day longer).
- Part of one month is compared with the same days of the month before, cut
  at the same point: December 1 to noon on the 17th against November 1 to
  noon on the 17th.
- Any other span is compared with the same length just before it.

Up to 45 days the chart has a point per day, up to 210 a point per week,
longer a point per month.

## Hours saved

Each task the portal did, times the minutes it would have taken someone by
hand. The administrator sets the minutes and the monthly goal on the page
(stored in `results_settings`; changes go to the activity log as
`results.settings_changed`).

| Task | Counted when | Default |
|---|---|---|
| Payment reminder sent | a WhatsApp reminder reached WhatsApp (sent, delivered or read; not simulated) | 5 min |
| Payment Plan Report read | a report is first applied; one per report date, however often it is imported again | 60 min |
| Weekly digest sent | a week's digest first goes, however many addresses it went to | 45 min |
| Missed call caught | a missed call in office hours, as the Calls page counts it | 3 min |
| Call-back reminder | a call-back reminder reaches someone (email and push for the same one count once) | 2 min |
| First message to a new lead | an automatic first message is sent | 3 min |
| Website lead logged | a website form arrives that is not spam | 3 min |

The goal defaults to 20 hours a month, the low end of Juan's 20 to 40. A month
is measured against the monthly goal (and, while it runs, shows the pace it is
on); any other period against the goal scaled to its days.

## Money collected

eImmigration's reports carry each invoice's paid amount and balance, not the
individual payments. So money collected is what changed between one imported
report and the next, for invoices the portal already had:

- how much "paid" went up; where the report has no paid figure, how much the
  balance came down (never for a voided invoice);
- netted per invoice within each chart point, so a figure corrected down on a
  later report is not counted twice;
- dated by the report, not the day the client paid. A payment shows on the
  report that first carried it.

An invoice seen for the first time adds nothing: what it had paid before has
no date. Nothing shows until a second report is in.

"Paid after a reminder" is money collected on a client's invoices, on a report
dated the day of a WhatsApp reminder to them or in the 30 days after it. It is
a fact about timing, not a claim that the reminder caused the payment.

## Missed calls

The same calls the Calls page counts: inbound, office hours (Mon–Fri 9–5),
proven not answered, not marked as needing no callback. Each is one of:

- returned by a call: the firm called the number, or answered it later;
- marked handled, no call: staff marked it handled, one by one or by clearing
  the list;
- still waiting: neither (the Calls page's "not called back");
- no number to call back.

The call-back rate counts only calls returned by a call, out of those with a
number. Time to call back is the median from the missed call to the call that
returned it. The call log starts on its first imported call; a period before
that says so.

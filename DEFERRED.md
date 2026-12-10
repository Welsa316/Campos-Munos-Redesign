# Deferred items from the megareview

Audit-flagged work that's been intentionally deferred. Each one has scope and
rationale so future-you (or another dev) can decide when to pick it up.

## Phase 1 automation: left out, and waiting on the firm (2026-11-11)

Built: `docs/phase1-automation.md`. Decided out of scope on 2026-11-11:

- **eImmigration API sync** and its scheduler. No verified API schema or
  credentials exist; `server/billing/providers/billing/index.js` is still the
  boundary only, and the file import is how billing data arrives. The sync
  needs: pagination, incremental reads, a single-run lock, "an older read
  never overwrites a newer one" (the importer's report-date rule already
  does this), and health on the Automation page.
- **Automatic monday.com payment-status sync.** Preview and apply stay
  manual. An automatic mode would run the existing `previewSync` →
  `applySync` after a successful import, behind its own flag, separate from
  `MONDAY_WRITES_ENABLED`.
- **Automatic payment reminders** (decided the same day, after a first
  version was built and removed). Every payment reminder is still approved by
  a person in Billing → Reminders; there is no rule-level "send automatically".
- ~~**Management digest**~~ Built on 2026-12-04 as its own feature, apart
  from the automation worker: `docs/weekly-digest.md`. Off until
  `WEEKLY_DIGEST_ENABLED=true`. Nothing from the automation itself is emailed
  outside the portal unless a second-level escalation address is set (it is
  empty).

Waiting on a decision or an asset from the firm, not on code:

- **Wording** of the acknowledgment, follow-up and missed-call messages (the
  defaults are drafts).
- **The wording of the text-consent box** on the contact form and the chat
  (added 2026-11-11, optional, `contact.smsConsent` in `site/src/i18n/`). It
  is a draft: the firm should approve it, and it should match the opt-in
  described in the number's carrier (TCR) registration. The site has no
  privacy policy page to link from it.
- **Whether a missed caller may be texted** at all (consent; RingCentral's
  policy on automated texts).
- **RingCentral**: Walid says (2026-11-11) the app has the SMS and Read
  Messages permissions and the number is registered. Not yet confirmed from
  the portal: the first real test text, or the Automation page after "Ask
  RingCentral now", will show it.
- **Google Calendar**: a service account, the calendar shared with it, and
  one test booking to confirm how Google lists the person who booked.

Follow-ups go by text only because a client's email reply cannot be seen by
the portal (see "Inbound email replies" below); that work would also allow an
email follow-up sequence.

Seen while building, not changed: the administrator's header runs off the
right edge at laptop widths on pages that show section labels from `xl`
(Integrations among them), and Sign out is 8px over at 375px. The Automation
page shows icons only below `2xl` to avoid it; the header itself is the open
decision noted under "Staff portal review (2026-11-05)".

## Blog: prerender article bodies (opened 2026-11-10)

The blog went live on 2026-11-10. The prerender writes only the `<head>`, so
crawlers that don't run JavaScript (most AI search crawlers) see each article's
title and description but not its body. Prerendering article bodies is the
next step if AI-search visibility matters. Open copy questions for Juan are
still in `docs/blog-articles-signoff.md`.

## Video CDN move (~474MB across 11 MP4s)

**State today:** the service-page videos live in `site/public/*.mp4` and are
served from the same origin as the rest of the site. Git LFS handles them
correctly during deploy (`site/nixpacks.toml` runs `git lfs pull` before
build), but every play streams from your Railway service's bandwidth pool.

| File | Size |
|---|---|
| `1-listo-defensa-en-corte-FX-listo.mp4` | 64 MB |
| `Peticiones-Familiares.mp4` | 58 MB |
| `VAWA.mp4`, `Visa-U-Listo-YT.mp4`, `Green-Card.mp4` | 57 MB each |
| `Ciudadania.mp4` | 48 MB |
| `Jovenes.mp4` | 47 MB |
| `3-Listo-Visa-T-fx-Listo.mp4` | 28 MB |
| `Listo-Proceso-consullar-fx-listo.mp4` | 21 MB |
| `2-Listo-Permiso-de-Trabajo-FX-Listo.mp4` | 20 MB |
| `Listo-DACA-Fx-LIsto.mp4` | 17 MB |

**Why defer:** can't be done without picking + provisioning a CDN.

**Options, cheapest → most-managed:**

1. **YouTube embeds** (free, zero bandwidth)
   - Upload videos to your existing YouTube channel (`@camposmunoslaw6542`)
   - Replace `<video :src="videoFile">` in `ServiceDetailPage.vue` with
     `<iframe :src="`https://www.youtube.com/embed/${ytId}`">`
   - Trade-off: branded YouTube player + suggested videos at end
   - DB change: `seoServices.js`'s `videoFile` becomes a YouTube ID string

2. **Cloudflare R2** (~$0.015/GB stored, **zero egress**)
   - Create R2 bucket, upload mp4s, point a custom subdomain at it
     (`videos.camulaw.com`)
   - Change `seoServices.js` `videoFile` paths from `/Green-Card.mp4` to
     `https://videos.camulaw.com/Green-Card.mp4`
   - Most cost-effective at scale; native HTML5 player retained

3. **Bunny CDN** (~$0.01/GB egress, $0.01/GB stored)
   - Similar to R2, slightly different pricing model
   - Comes with built-in image optimization too

**Files to touch:**
- `site/src/data/seoServices.js:53,61,75,83,91,99,113,127,135,143,151` —
  each service's `videoFile` path

After moving, the 474MB of mp4s can stay in Git LFS (for backup) but no
longer need to ship to clients. Removing them from LFS later would shrink
the clone by ~474MB.

## SSR / prerender via vite-ssg

**Attempted, rolled back.** The package was installed, main.js was
refactored to the ViteSSG factory pattern, and a build succeeded BUT:

1. App.vue's watchers for `<html lang>` and admin-noindex meta hit
   `document is not defined` errors during prerender. Each needs a
   `typeof document !== 'undefined'` guard.
2. Dynamic routes (`/servicios/:slug`, `/servicios/:service/:location`,
   `/el-equipo/:member`) emitted as literal `:slug.html` paths instead of
   one HTML file per service. Would need `ssgOptions.includedRoutes` to
   explicitly expand:
   - 15 services × 5 SEO locations = 75 service+location combinations
   - 15 base service slugs
   - 4 team members
   - Plus the static routes (home, about, contact, payment, services)
3. `useScrollReveal`, the chat widget's localStorage init, and any
   IntersectionObserver usage need similar SSR guards.

**Worth doing** for social-share crawlers (Facebook/iMessage/LinkedIn) that
don't run JS — service-page links would then show proper per-page OG
previews instead of the homepage's. Homepage sharing already works thanks
to the static OG block in `site/index.html`.

**Scope:** ~3-4 hours of focused work — refactor main.js, audit + guard
every browser-API call in components, set up the path expansion in
`includedRoutes`, run + verify each prerendered route.

**The SSR-safe guard in `site/src/i18n/index.js`** was kept from the
attempt since it's also useful defensive code — it doesn't affect runtime
behaviour.

## Inbound email replies

**Today:** when the admin replies in the dashboard, an email goes via Resend
to the client. If the client hits "Reply" in their email client, that reply
arrives at `RESEND_FROM_EMAIL` (whatever inbox you configure on Railway) —
i.e., the firm's normal email. It does NOT appear in the dashboard's chat
thread.

**Optional improvement:** wire Resend Inbound (or Postmark/SendGrid inbound)
so client email-replies land back in `chat_messages` for that submission.
Then the admin sees the full conversation in one place.

Scope: ~2-3 hours including DNS verification and a webhook endpoint.

## Image CDN / responsive variants

Images are now compressed (138MB → 3.6MB) but still ship as single files.
For real perf, add a `<picture>` with `srcset` so mobile gets a 480w/768w
variant instead of the full 1800-2000w hero. Easiest path: a Vite plugin
like `vite-imagetools` that generates variants at build time.

Scope: ~2 hours.

## Megareview (July) — flagged refactors / trade-offs (NOT auto-fixed)

The July megareview verified these as real but they were **not** applied in the
safe-fix pass because each is a refactor or a deliberate trade-off that needs a
decision or carries regression risk. The safe findings were fixed in commits
`7e22796` (backend), `c80e99e` (resilience), `cf2ac2e` (a11y), `ebd5c07`
(motion-perf), `0d6545f` (dedup).

- **FontAwesome `dom.watch()` MutationObserver** (`site/src/icons.js:96`) — a
  document-wide observer runs for the whole SPA lifetime to swap `<i>`→`<svg>`.
  Proper fix: render via `<font-awesome-icon>` (compile-time SVG). Touches ~76
  `<i>` usages and `dom.watch()` is currently relied on for dynamically-rendered
  icons, so it's a real refactor (~2-3h + full icon regression check).
- **CSP `unsafe-inline`** (`server/index.js:53,60`) — needed today for the inline
  JSON-LD + gtag/dataLayer scripts. Hardening = per-response nonces (helmet
  nonce fn) or hashed/external scripts; risk of breaking analytics/JSON-LD on a
  static SPA index. ~2h + verify.
- **Build config (nixpacks) untangling** — root `nixpacks.toml` install phase
  calls `npm run install:all`, which does NOT exist in root `package.json`
  (only `postinstall`/`build`/`start`, per Railpack). BUT `site/nixpacks.toml`
  runs `git lfs pull` for the ~474MB of LFS videos. So it's NOT simply dead —
  which builder Railway actually uses (Railpack vs Nixpacks) must be confirmed
  from the Railway dashboard before deleting/editing either file. Do not touch
  blind; verify against a real deploy.
- **`pool.js` `rejectUnauthorized:false`** (`server/db/pool.js:10`) — standard
  Railway-Postgres trade-off (self-signed internal cert). Flipping to `true`
  needs the provider CA / internal-network URL or it breaks the DB connection.
- **Admin submissions pagination** (`server/routes/submissions.js:140,149`) —
  list silently caps at 100 (max 200) and returns a bare array with no total /
  has_more. Low urgency (won't hit the cap at launch); needs a small pagination
  UI in `AdminDashboard.vue` + a `count(*) OVER()` or header. ~1-2h.
- **CSV export cursor-in-transaction** (`server/routes/submissions.js:340`) —
  holds one pooled connection idle-in-transaction for the whole download. The
  transaction is required for the DB cursor; admin-only + rare, so low impact.
- **`socials` array duplication** (`SiteHeader.vue:242`, `SiteFooter.vue:93`,
  `ContactPage.vue:225`) — hrefs/labels are shareable, but the brand colors
  DIFFER between header (true brand colors) and footer (softer variants), which
  may be intentional. Extract href/icon/label to `data/socials.js`; keep color
  a per-surface override. Needs a design call so unifying doesn't regress a
  surface's look.
- **`src/data/source/*.txt`** (7 files) — reference transcripts checked into the
  source tree but never imported. Move to a top-level `content-source/` (or
  delete) so `src/` is code-only. Cosmetic; safe `git mv`.
- **Mobile drawer accordion `max-height` animation** (`SiteHeader.vue`) —
  animates a layout property. A grid-rows `0fr→1fr` reveal is nicer, but the
  current `max-h-[56rem]` was set deliberately to fix a services-list clipping
  bug; changing it risks re-introducing that. Low priority.

Dropped as false positives during verification: `frontend/` "dead dir" (empty +
untracked), committed secrets (none; gitignored), missing i18n keys (parity is
160/160), ContactPage `v-html` XSS (static content), unprotected admin routes
(`requireAuth` present), `seed.js` default admin (already guarded), the
`icons.js` console.log (DEV-gated).

## Admin-dashboard DRY refactors (from the 2026-07-09 admin review)

Deferred by choice — these are pure simplify/DRY cleanups with no active defect
(all P2, "simplify" dimension). Verified real; scoped for a dedicated pass.

- **Shared email util** — `new Resend(...)` + `RESEND_FROM_EMAIL` fallback + the
  branded HTML wrapper are copy-pasted across 3 send sites in
  `server/routes/submissions.js`. Extract `server/utils/email.js` with a lazy
  singleton client + `sendBrandedEmail({ to, replyTo, subject, heading, bodyHtml })`.
- **`resolveAdmin(token)`** — `/verify` in `server/routes/auth.js` re-implements
  the token-validation logic in `server/middleware/auth.js` step for step.
  Extract one helper both call, so a future auth change can't drift between them.
- **`unwrap(res, fallback)` helper** — the "parse JSON then throw on !ok" block is
  duplicated in `useApi.js`, `useAuth.js` login, and `ChangePasswordModal.vue`
  (the two auth paths bypass apiFetch to avoid its 401 redirect). Export one
  helper from `useApi.js` they all call.
- **`useAdminLabels` composable** — `consultationLabel`/`formatCountry` wrappers +
  the `useI18n()` destructure are duplicated in `SubmissionDetail.vue` and
  `SubmissionList.vue`.
- **Shared `CONSULTATION_TYPES`** — the 15-element whitelist is triplicated
  (`server/routes/submissions.js`, `site/src/data/consultationTypes.js`, the DB
  CHECK in `server/db/migrate.js`), held together only by a comment. Genuine
  cross-package refactor (site/ ↔ server/ import boundary) — scope on its own.

## Staff roles and WhatsApp inbox (2026-10-29)

Open items from adding capabilities, the front desk / billing paralegal
roles and the shared WhatsApp inbox (docs/staff-accounts.md):

- **First sign-in password change is not enforced.** `staff.js` prints a
  temporary password and the docs ask the person to change it; the portal
  does not force it. Small: a `must_change_password` flag checked at login.
- **Simulated delivery receipts for inbox replies.** The mock sends inbox
  replies without later "delivered"/"read" receipts (reminders get them), so
  in simulation a reply stays at "sent". Real receipts from Meta are read
  from `whatsapp_events` and do show.
- **Conversation list preview ignores number variants for reminders.** The
  thread shows reminders sent to either form of a Mexican/Argentine number;
  the list's last-message preview only counts reminders sent to the exact
  number the client writes from. Cosmetic.
- ~~**No staff-management screen**~~. Done 2026-11-02: the Team tab
  (administrators only), with an activity log of every change.

## Team tab and activity log (2026-11-02)

- **Activity log retention.** `staff_activity` grows without limit (rows are
  small, and a few hundred a day is the expected volume). Add a retention
  window only if the firm sets one; nothing deletes rows today.
- **Reads are not logged.** Opening a lead or a conversation is not
  recorded, only changes and downloads. If the firm wants "who looked at
  this client", log the record-detail GETs (not the list polls, which
  would bury everything else).

## Staff portal review (2026-11-05): known future work

The review (one coordinator, seven parallel agents, every finding checked
against the code) found 1 P0, 28 P1 and 61 P2. The P0 and all P1s were
fixed (PRs from `fix/review-server` and `fix/review-portal-resilience`).
Left for later, by name:

**Needs a decision**
- **Home tilt and greeting lift (#14).** The Home cards tilt toward the
  pointer and the greeting's letters lift under it. Hover scale-ups and
  rises were removed everywhere else (the standing "nothing moves up on
  hover" rule); these two stay until someone says whether they are the
  one signature moment or should go too.

**Real refactors (each its own PR)**
- #59 one route error wrapper instead of six copies (`routes/*.js`).
- #4 extension: keep `last_message_*` on `wa_conversations` at ingest so
  the WhatsApp list stops scanning all history (the write-on-GET is fixed).
- #29 extension: serve classification labels from the API too.
- #45 / #43 batch `upsertCalls` in one transaction; take an advisory lock
  around migrations and skip re-validating unchanged constraints.
- #56 / #57 / #63 portal duplication: three `put` helpers, PortalHeader
  not reused in four views, duplicated formatters.
- #79 / #80 / #82 / #84 type-size, tracking, z-index and radius tokens.

**P2, security and backend**
The rest were fixed on `fix/review-p2-server`. Left:
- #52 no retention policy for `staff_activity`, `whatsapp_events` and
  `billing_audit_events` (needs the firm to say how long to keep them);
  `/api/billing/invoices` capped at 500 with no offset (needs paging in
  the portal); error bodies still vary (`{error}` / `{error,code}` /
  `{error,errors[]}`), folded into #59. Every API error now carries
  `requestId`.
- Production env to set (warnings at boot until then): `PG_CA_CERT` or a
  `*.railway.internal` `DATABASE_URL` (#35); `RINGCENTRAL_TOKEN_ENCRYPTION_KEY`
  (#38; setting it means connecting RingCentral again). Optional:
  `RINGOUT_ALLOWED_COUNTRY_CODES`, `RINGOUT_DAILY_LIMIT` (#33).

**P2, portal**
The rest were fixed on `fix/review-p2-portal` (#58, #64-#78, #81, #83,
#85-#103 and the Inbox header at phone width). Kept on purpose:
- #88: SplitText and TiltedCard stay eager on Home. GSAP core loads there
  anyway (RiseIn, Themes), so loading them later would only add a flash on
  the greeting; ScrollTrigger, the part Home never used, is now fetched on
  demand.
- #94: the avatars are 128 px PNGs, not WebP; the picker's preview (75 px)
  is slightly soft on a 2x screen. Revisit if anyone notices.
- #53: the `rc_calls.legs` column is no longer written or read; dropping
  it is a migration for later.

## WhatsApp inbox: files, search, labels, forwarding (2026-12-04)

Built on `feat/whatsapp-inbox-media`. Left out, by name:

- **Group chats.** Not possible for this number: Meta's Groups API needs an
  Official Business Account and does not cover numbers on the Business app.
- **Phone calls.** Meta's Calling API needs a messaging limit of 2,000; the
  number's is 250 until business verification goes through. Then it is a
  build of its own (answering in the browser, or SIP to the office phones),
  incoming calls only in the US.
- **Writing after 24 hours.** WhatsApp's rule. The workaround is a "Message
  client" button that sends an approved template; it needs a template
  approved by Meta first (the firm's side), then a small build.
- **File retention and size.** Files are kept in Postgres (`wa_media`) with no
  retention window, like `whatsapp_events` (#52 above). If the database grows
  faster than is comfortable, move the bytes to object storage; nothing
  outside `server/whatsapp/media.js` reads them.
- **Opening a PDF in the page.** Documents download; they do not preview.
  (An installed app hands a new window to the operating system.)
- **Sending video or a voice note recorded in the portal.** Only forwarding
  sends those today.
- **`sr-only` text inside a scrolling list.** The chat list's own
  "Waiting for a reply" text is absolutely positioned inside a scroll box
  with no positioned ancestor, the pattern that made the page itself scroll
  when a file card did it (fixed there). Harmless at today's list lengths;
  give the list `position: relative` when next touched.

## One inbox and staff texting (2026-12-08)

Built on `feat/unified-inbox`. Left out or left behind, by name:

- ~~**Texts: pictures and files (MMS).**~~ Built 2026-12-10
  (`feat/sms-pictures`): incoming pictures and files are copied from
  RingCentral into `sms_media` and show in the thread. Still left: staff
  *sending* a picture by text (RingCentral's MMS send takes a multipart
  request and costs more per message; nobody has asked for it yet).
- **Texts: labels, forwarding, deleting a conversation.** WhatsApp has
  them. Deleting needs its own answer: the hidden-numbers list is shared
  with WhatsApp, so "delete and hide" on a text would also hide that
  number's WhatsApp chat.
- **Texts arrive within half a minute, not at once.** They are polled.
  RingCentral can push them (a message-store subscription beside the
  call-event one).
- **`WhatsAppView.vue` still carries its own list pane**, unused now that
  it is only drawn embedded in the inbox. Real refactor: lift the thread
  into its own component and delete the list half (about 150 lines).
- **Two list shortcuts on website messages are gone**: changing status and
  opening notes straight from the row. Both are one click further, inside
  the lead. Bring them back as row actions if staff miss them.
- **One row per person.** Declined for now (Walid, 2026-12-08): several
  clients can share a phone number. Each row names the other channels the
  number has a conversation on instead.
- **The inbox's WhatsApp page is capped at 200 chats** by
  `whatsapp/inbox.js` (the same cap the old WhatsApp page had), and the
  list scans all history on every poll (#4 above).
- **A new WhatsApp message or text sends no notification.** Only new
  website messages do. The tab title now counts everyone waiting, on
  every channel.


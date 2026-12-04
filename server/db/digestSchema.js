// The weekly digest (server/digest/, docs/weekly-digest.md). Additive and
// safe to run on every deploy.
//
// One row per week and recipient, keyed by the week's first day and the
// address. The row is what makes the email go out once: a run claims it
// before it sends, so a second instance, a restart or a retry finds it taken.
// The recipient is part of the key so a test send from a development machine
// (to its one allowlisted address) can never use up the week for Juan.
//   sending  claimed; the provider is being called (or the process died
//            mid-call: taken up again after a while, with the same
//            idempotency key, so it still goes out once)
//   sent     the provider accepted it
//   failed   it did not go; tried again while attempts remain
// Counts and codes only: the figures themselves are not kept.
export const DIGEST_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS weekly_digests (
    period_start DATE NOT NULL,
    period_end DATE NOT NULL,
    status VARCHAR(8) NOT NULL CHECK (status IN ('sending', 'sent', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 1,
    recipient TEXT NOT NULL,
    provider_id TEXT,
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    sent_at TIMESTAMPTZ,
    PRIMARY KEY (period_start, recipient)
  );
`

export async function applyDigestSchema(db) {
  await db.query(DIGEST_SCHEMA_SQL)
}

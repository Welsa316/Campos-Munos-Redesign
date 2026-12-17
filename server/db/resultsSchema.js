// The Results page (server/results/, docs/results.md). Additive and safe to
// run on every deploy.
//
// What the administrator set on the page, one row per setting:
//   minutes.<task>   the minutes a person would spend on that task by hand
//   goal_hours       the staff hours a month the portal is meant to save
// A setting with no row uses its default (results/figures.js).
export const RESULTS_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS results_settings (
    key VARCHAR(48) PRIMARY KEY,
    value INTEGER NOT NULL CHECK (value >= 0 AND value <= 600),
    updated_by INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
`

export async function applyResultsSchema(db) {
  await db.query(RESULTS_SCHEMA_SQL)
}

// The name the firm saved for a phone number, and how far staff have read
// each chat (server/contacts/names.js).
//
// A saved name belongs to the number, not to one channel: saved on a
// WhatsApp chat, it names the same number's texts and calls too. Until
// December 2026 each WhatsApp chat and text conversation kept its own
// (saved_name on wa_conversations and sms_conversations); those are moved
// here once and the old columns left empty.
export async function applyContactNamesSchema(client) {
  await client.query(`
  -- phone_key: cm_phone_key() of the number, the key calls, leads and
  -- texts already match on. Clearing a name keeps the row with no name, so
  -- updated_at always moves (the Calls page watches it).
  CREATE TABLE IF NOT EXISTS contact_names (
    phone_key TEXT PRIMARY KEY CHECK (phone_key <> ''),
    name TEXT CHECK (name IS NULL OR length(name) BETWEEN 1 AND 80),
    saved_by INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );

  -- Names saved before this table, newest per number. Nothing to move after
  -- the first run: every name is saved here from then on.
  INSERT INTO contact_names (phone_key, name, saved_by, updated_at)
  SELECT DISTINCT ON (k) k, LEFT(name, 80), saved_by, at FROM (
    SELECT cm_phone_key(wa_id) AS k, saved_name AS name, saved_name_by AS saved_by, COALESCE(saved_name_at, NOW()) AS at
      FROM wa_conversations WHERE NULLIF(TRIM(saved_name), '') IS NOT NULL
    UNION ALL
    SELECT phone_key, saved_name, saved_name_by, COALESCE(saved_name_at, NOW())
      FROM sms_conversations WHERE NULLIF(TRIM(saved_name), '') IS NOT NULL
  ) old
  WHERE k IS NOT NULL AND k <> ''
  ORDER BY k, at DESC
  ON CONFLICT (phone_key) DO NOTHING;
  UPDATE wa_conversations c SET saved_name = NULL
   WHERE c.saved_name IS NOT NULL AND EXISTS (SELECT 1 FROM contact_names n WHERE n.phone_key = cm_phone_key(c.wa_id));
  UPDATE sms_conversations c SET saved_name = NULL
   WHERE c.saved_name IS NOT NULL AND EXISTS (SELECT 1 FROM contact_names n WHERE n.phone_key = c.phone_key);

  -- Read up to this moment: a chat whose last message from the person is
  -- no newer than this is not waiting, though nobody replied. Set when the
  -- history imported in December 2026 was marked read; a new message from
  -- the person makes the chat waiting again.
  ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS read_through TIMESTAMPTZ;
  ALTER TABLE sms_conversations ADD COLUMN IF NOT EXISTS read_through TIMESTAMPTZ;
  `)
}

export default applyContactNamesSchema

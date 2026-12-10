// Text messages in the staff inbox (server/sms/inbox.js).
//
// Until December 2026 the portal kept no text of any SMS: the automation
// stored only who wrote, when and what kind (rc_sms_inbound), and staff read
// and answered in RingCentral. The inbox keeps the words, because people
// work the conversation here now. They are a copy of what RingCentral holds:
// read from its message store (both directions, so a text sent from
// RingCentral's own app shows too), the last 90 days when this started.

export async function applySmsSchema(client) {
  await client.query(`
  -- One conversation per phone number (phone_key: digits, North American
  -- numbers as their last ten, the same key calls and leads match on).
  CREATE TABLE IF NOT EXISTS sms_conversations (
    id BIGSERIAL PRIMARY KEY,
    phone_key TEXT NOT NULL UNIQUE CHECK (phone_key <> ''),
    -- As RingCentral writes it, with the country code: what a reply is sent to.
    number TEXT NOT NULL,
    status VARCHAR(10) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
    assigned_to INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
    assigned_by INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
    assigned_at TIMESTAMPTZ,
    closed_by INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
    closed_at TIMESTAMPTZ,
    -- The name staff saved for the number, as on WhatsApp chats.
    saved_name TEXT,
    saved_name_by INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
    saved_name_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_sms_conversations_assigned ON sms_conversations(assigned_to);

  -- kind: what an incoming text is, by the same reading the automation uses
  -- (automation/suppression.js): opt_out (STOP), opt_in (START), help, reply.
  -- status: 'received' for incoming; for outgoing 'pending' (written before
  -- RingCentral is called, so a crash mid-send is never mistaken for "not
  -- sent"), then sent, delivered, failed or unknown.
  -- sent_by NULL on an outgoing text: it was sent from RingCentral itself,
  -- or by an automation.
  CREATE TABLE IF NOT EXISTS sms_messages (
    id BIGSERIAL PRIMARY KEY,
    conversation_id BIGINT NOT NULL REFERENCES sms_conversations(id) ON DELETE CASCADE,
    rc_message_id TEXT UNIQUE,
    direction VARCHAR(3) NOT NULL CHECK (direction IN ('in', 'out')),
    body TEXT NOT NULL DEFAULT '',
    has_attachment BOOLEAN NOT NULL DEFAULT FALSE,
    kind VARCHAR(10) NOT NULL DEFAULT 'reply' CHECK (kind IN ('reply', 'opt_out', 'opt_in', 'help')),
    status VARCHAR(10) NOT NULL CHECK (status IN ('received', 'pending', 'sent', 'delivered', 'failed', 'unknown')),
    error_code TEXT,
    sent_by INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
    idempotency_key TEXT UNIQUE,
    at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_sms_messages_conv ON sms_messages(conversation_id, at);

  -- Internal notes: seen by staff only, never sent.
  CREATE TABLE IF NOT EXISTS sms_conversation_notes (
    id BIGSERIAL PRIMARY KEY,
    conversation_id BIGINT NOT NULL REFERENCES sms_conversations(id) ON DELETE CASCADE,
    author_id INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
    body TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_sms_conversation_notes_conv ON sms_conversation_notes(conversation_id, created_at);

  -- Pictures and files that came with a text (MMS), copied from RingCentral
  -- (server/sms/media.js). attachments_read_at: when the text's list of
  -- attachments was recorded here (set at once for a text read with its
  -- list; texts read before December 2026 have it looked up one by one).
  ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS attachments_read_at TIMESTAMPTZ;
  ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS attachment_tries SMALLINT NOT NULL DEFAULT 0;
  ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS attachment_tried_at TIMESTAMPTZ;
  CREATE INDEX IF NOT EXISTS idx_sms_messages_attachments_unread ON sms_messages(id) WHERE has_attachment AND attachments_read_at IS NULL;

  -- One row per picture or file. Deleting the text deletes its files.
  -- status: pending (not copied yet), stored, failed (RingCentral no longer
  -- has it, or five tries failed), too_large.
  CREATE TABLE IF NOT EXISTS sms_media (
    id BIGSERIAL PRIMARY KEY,
    message_id BIGINT NOT NULL REFERENCES sms_messages(id) ON DELETE CASCADE,
    rc_attachment_id TEXT NOT NULL CHECK (rc_attachment_id ~ '^[0-9]{1,25}$'),
    kind VARCHAR(10) NOT NULL CHECK (kind IN ('image', 'audio', 'video', 'document')),
    mime_type TEXT,
    filename TEXT,
    byte_size INTEGER,
    bytes BYTEA,
    status VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'stored', 'failed', 'too_large')),
    attempts SMALLINT NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (message_id, rc_attachment_id)
  );
  CREATE INDEX IF NOT EXISTS idx_sms_media_message ON sms_media(message_id);
  CREATE INDEX IF NOT EXISTS idx_sms_media_pending ON sms_media(status) WHERE status = 'pending';
  `)
}

export default applySmsSchema

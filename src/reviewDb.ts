import { getPool } from "./db.js";
import type { ReviewKind, ReviewResult } from "./review.js";
import type { EmailSummary } from "./types.js";

// --- Schema ---

/** Create the review tables. Every statement is idempotent; mirrored in db/schema.sql. */
export async function ensureReviewTables(): Promise<void> {
  const pool = getPool();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS review_signals (
      email_id      TEXT PRIMARY KEY,
      sender        TEXT NOT NULL,
      subject       TEXT NOT NULL,
      received_at   TIMESTAMPTZ NOT NULL,
      signal        TEXT NOT NULL DEFAULT 'flagged' CHECK (signal IN ('flagged')),
      first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS review_items (
      email_id    TEXT PRIMARY KEY,
      sender      TEXT NOT NULL,
      subject     TEXT NOT NULL,
      received_at TIMESTAMPTZ NOT NULL,
      flagged     BOOLEAN NOT NULL DEFAULT false,
      kind        TEXT NOT NULL CHECK (kind IN ('act', 'brief', 'none')),
      summary     TEXT,
      act         TEXT,
      due_date    DATE,
      warnings    JSONB NOT NULL DEFAULT '[]'::jsonb,
      model       TEXT NOT NULL,
      reviewed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      done_at     TIMESTAMPTZ
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS review_items_open_acts_idx
    ON review_items (due_date) WHERE kind = 'act' AND done_at IS NULL
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS review_items_reviewed_at_idx ON review_items (reviewed_at DESC)
  `);
}

function senderOf(email: EmailSummary): string {
  return email.from.map((from) => from.email.toLowerCase()).join(", ");
}

// --- Signals ---

/** Record flagged archived mail. Re-seeing a flag only bumps last_seen_at. */
export async function recordFlagSignals(emails: EmailSummary[]): Promise<void> {
  if (emails.length === 0) return;
  await getPool().query(
    `INSERT INTO review_signals (email_id, sender, subject, received_at)
     SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::timestamptz[])
     ON CONFLICT (email_id) DO UPDATE SET last_seen_at = now()`,
    [
      emails.map((email) => email.id),
      emails.map(senderOf),
      emails.map((email) => email.subject.slice(0, 300)),
      emails.map((email) => email.receivedAt),
    ]
  );
}

// --- Items ---

/** Already-reviewed email IDs, mapped to whether they were flagged when reviewed. */
export async function getReviewedEmailIds(emailIds: string[]): Promise<Map<string, boolean>> {
  if (emailIds.length === 0) return new Map();
  const result = await getPool().query<{ email_id: string; flagged: boolean }>(
    `SELECT email_id, flagged FROM review_items WHERE email_id = ANY($1::text[])`,
    [emailIds]
  );
  return new Map(result.rows.map((row) => [row.email_id, row.flagged]));
}

/**
 * Save one result. A later review of the same email (it was flagged after a first,
 * unflagged review) replaces the result but keeps a completed act's done_at.
 */
export async function saveReviewItem(
  email: EmailSummary,
  flagged: boolean,
  result: ReviewResult,
  model: string
): Promise<void> {
  await getPool().query(
    `INSERT INTO review_items
       (email_id, sender, subject, received_at, flagged, kind, summary, act, due_date, warnings, model)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)
     ON CONFLICT (email_id) DO UPDATE
     SET flagged = EXCLUDED.flagged, kind = EXCLUDED.kind, summary = EXCLUDED.summary,
         act = EXCLUDED.act, due_date = EXCLUDED.due_date, warnings = EXCLUDED.warnings,
         model = EXCLUDED.model, reviewed_at = now()`,
    [
      email.id,
      senderOf(email),
      email.subject.slice(0, 300),
      email.receivedAt,
      flagged,
      result.kind,
      result.summary,
      result.act,
      result.due,
      JSON.stringify(result.warnings),
      model,
    ]
  );
}

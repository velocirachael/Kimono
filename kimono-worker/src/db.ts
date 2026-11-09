// The storage layer. Replaces kimono-admin/lib/github.ts (~250 lines of
// GitHub API calls and events.js string surgery) with plain SQL. The
// "atomic commit" of the old design is now a D1 batch — all statements
// succeed or none do.

import type { ConfirmBatchRequest, EventEntry, NewsletterDraft, PendingEvent, PendingSignup, Role } from "./types";

// "Sep 3, 2026" → "2026-09-03"; ISO passes through; unparseable returns null.
export function toISODate(dateStr: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return dateStr;
  const d = new Date(dateStr + " 00:00:00");
  if (isNaN(d.getTime())) return null;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function normalizeTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, " ");
}

// Catches the same event arriving twice (re-scanned, re-submitted) before it
// ever reaches the review queue — often with worse data the second time.
// Matches on title + date; dates are compared ISO-normalized since the same
// event can arrive as "Sep 3, 2026" one time and "2026-09-03" another.
export async function isDuplicateEvent(db: D1Database, date: string, title: string): Promise<boolean> {
  const wantTitle = normalizeTitle(title);
  if (!wantTitle) return false;
  const wantDate = toISODate(date) ?? date;

  const { results } = await db
    .prepare(
      `SELECT date FROM events WHERE published = 1 AND lower(trim(title)) = ?
       UNION ALL
       SELECT date FROM pending_events WHERE status = 'pending' AND lower(trim(title)) = ?`
    )
    .bind(wantTitle, wantTitle)
    .all<{ date: string }>();

  return results.some((r) => (toISODate(r.date) ?? r.date) === wantDate);
}

export async function listEvents(db: D1Database): Promise<EventEntry[]> {
  const { results } = await db
    .prepare("SELECT date, title, host, location, description, link FROM events WHERE published = 1 ORDER BY date ASC")
    .all<EventEntry>();
  return results;
}

function rowToPendingEvent(r: Record<string, unknown>): PendingEvent {
  return {
    id: r.id as string,
    source: "tally",
    submittedAt: r.submitted_at as string,
    status: r.status as PendingEvent["status"],
    date: (r.date as string) ?? "",
    title: (r.title as string) ?? "",
    host: (r.host as string) ?? "",
    location: (r.location as string) ?? "",
    description: (r.description as string) ?? "",
    link: (r.link as string) ?? "",
  };
}

function rowToPendingSignup(r: Record<string, unknown>): PendingSignup {
  return {
    id: r.id as string,
    source: r.source as PendingSignup["source"],
    submittedAt: r.submitted_at as string,
    status: r.status as PendingSignup["status"],
    email: r.email as string,
    name: (r.name as string) || undefined,
    type: r.type as PendingSignup["type"],
  };
}

export async function listPending(db: D1Database): Promise<{ events: PendingEvent[]; signups: PendingSignup[] }> {
  const [ev, su] = await db.batch([
    db.prepare("SELECT * FROM pending_events WHERE status = 'pending' ORDER BY submitted_at ASC"),
    db.prepare("SELECT * FROM pending_signups WHERE status = 'pending' ORDER BY submitted_at ASC"),
  ]);
  return {
    events: (ev.results as Record<string, unknown>[]).map(rowToPendingEvent),
    signups: (su.results as Record<string, unknown>[]).map(rowToPendingSignup),
  };
}

export async function insertPendingEvent(db: D1Database, e: PendingEvent): Promise<void> {
  await db
    .prepare(
      `INSERT OR REPLACE INTO pending_events (id, source, submitted_at, status, date, title, host, location, description, link, raw)
       VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(e.id, e.source, e.submittedAt, e.date, e.title, e.host, e.location, e.description, e.link, JSON.stringify(e.raw ?? null))
    .run();
}

export async function insertPendingSignup(db: D1Database, s: PendingSignup): Promise<void> {
  await db
    .prepare(
      `INSERT OR REPLACE INTO pending_signups (id, source, submitted_at, status, email, name, type, raw)
       VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)`
    )
    .bind(s.id, s.source, s.submittedAt, s.email, s.name ?? null, s.type, JSON.stringify(s.raw ?? null))
    .run();
}

// The old design's "one atomic, syntax-checked commit" becomes one atomic
// D1 batch: publish approved events, mark everything decided. Approved and
// denied rows stay in the pending tables with their final status — a free
// audit trail the JSON files never had.
export async function confirmBatch(db: D1Database, req: ConfirmBatchRequest): Promise<void> {
  const stmts: D1PreparedStatement[] = [];

  for (const e of req.approvedEvents) {
    const iso = toISODate(e.date) ?? e.date; // keep as-is if unparseable; steward will flag it
    stmts.push(
      db
        .prepare("INSERT INTO events (date, title, host, location, description, link) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(iso, e.title, e.host, e.location, e.description, e.link),
      db
        .prepare(
          "UPDATE pending_events SET status = 'approved', date = ?, title = ?, host = ?, location = ?, description = ?, link = ? WHERE id = ?"
        )
        .bind(iso, e.title, e.host, e.location, e.description, e.link, e.id)
    );
  }
  for (const id of req.deniedEventIds) {
    stmts.push(db.prepare("UPDATE pending_events SET status = 'denied' WHERE id = ?").bind(id));
  }
  for (const s of req.approvedSignups) {
    stmts.push(db.prepare("UPDATE pending_signups SET status = 'approved', type = ? WHERE id = ?").bind(s.type, s.id));
  }
  for (const id of req.deniedSignupIds) {
    stmts.push(db.prepare("UPDATE pending_signups SET status = 'denied' WHERE id = ?").bind(id));
  }

  if (stmts.length > 0) await db.batch(stmts);
}

// Access verifies WHO is calling (an email); this looks up WHAT they may
// do. No row = not a recognized member, even if Access let them past
// login — the caller must treat that as no access, not as admin.
export async function getMemberRole(db: D1Database, email: string): Promise<Role | null> {
  if (!email) return null;
  const row = await db.prepare("SELECT role FROM members WHERE email = ?").bind(email.trim().toLowerCase()).first<{ role: string }>();
  return (row?.role as Role) ?? null;
}

export async function getNewsletterDraft(db: D1Database): Promise<NewsletterDraft> {
  const row = await db
    .prepare("SELECT subject, body, updated_at, updated_by FROM newsletter_draft WHERE id = 1")
    .first<{ subject: string; body: string; updated_at: string; updated_by: string | null }>();
  if (!row) return { subject: "", body: "", updatedAt: "" };
  return { subject: row.subject, body: row.body, updatedAt: row.updated_at, updatedBy: row.updated_by ?? undefined };
}

export async function saveNewsletterDraft(db: D1Database, subject: string, body: string, updatedBy: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO newsletter_draft (id, subject, body, updated_at, updated_by) VALUES (1, ?, ?, datetime('now'), ?)
       ON CONFLICT(id) DO UPDATE SET subject = excluded.subject, body = excluded.body, updated_at = excluded.updated_at, updated_by = excluded.updated_by`
    )
    .bind(subject, body, updatedBy)
    .run();
}


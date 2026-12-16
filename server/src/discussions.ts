import { randomUUID } from "node:crypto";
import { db } from "./db.ts";
import { renderMarkdown } from "./markdown.ts";

export type ThreadKind = "page" | "issue";
export type ImportedComment = {
  subject: string;
  id: string;
  parent: string | null;
  author: string;
  body: string;
  created: string | null;
};

export async function prepareDiscussions() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS comments (
      kind text NOT NULL CHECK (kind IN ('page', 'issue')),
      subject text NOT NULL,
      id text NOT NULL,
      parent_id text,
      author text NOT NULL,
      body text NOT NULL,
      source text NOT NULL,
      created_at timestamptz,
      PRIMARY KEY (kind, subject, id)
    );
    CREATE INDEX IF NOT EXISTS comments_order ON comments (kind, subject, created_at, id);
  `);
}

export async function readComments(kind: ThreadKind, subject: string, offset: number) {
  const { rows } = await db.query(`
    SELECT id, parent_id, author, body, source, created_at FROM comments
    WHERE kind = $1 AND subject = $2 ORDER BY created_at NULLS LAST, id LIMIT 101 OFFSET $3
  `, [kind, subject, offset]);
  return {
    rows: rows.slice(0, 100).map(({ body, ...row }) => ({
      ...row, ...(row.source === "confluence" ? { html: renderMarkdown(body) } : { body }),
    })),
    nextOffset: rows.length > 100 ? offset + 100 : null,
  };
}

export async function addComment(kind: ThreadKind, subject: string, parent: string | null, author: string, body: string) {
  const { rows: [comment] } = await db.query(`
    INSERT INTO comments (kind, subject, id, parent_id, author, body, source, created_at)
    SELECT $1, $2, $3, $4, $5, $6, 'local', now()
    WHERE $4::text IS NULL OR EXISTS (
      SELECT 1 FROM comments WHERE kind = $1 AND subject = $2 AND id = $4
    )
    RETURNING id
  `, [kind, subject, randomUUID(), parent, author, body]);
  return comment ?? null;
}

export async function saveImportedComments(client: Pick<typeof db, "query">, source: "confluence" | "jira", instance: string, records: ImportedComment[]) {
  if (!records.length) return 0;
  const kind = source === "confluence" ? "page" : "issue";
  const prefix = source + ":" + instance + ":";
  const { rowCount } = await client.query(`
    INSERT INTO comments (kind, subject, id, parent_id, author, body, source, created_at)
    SELECT $1, $2 || row.subject, $3 || ':' || row.id,
      CASE WHEN row.parent IS NOT NULL THEN $3 || ':' || row.parent END,
      row.author, row.body, $3, row.created
    FROM jsonb_to_recordset($4::jsonb) AS row
      (subject text, id text, parent text, author text, body text, created timestamptz)
    ON CONFLICT (kind, subject, id) DO UPDATE SET parent_id = EXCLUDED.parent_id,
      author = EXCLUDED.author, body = EXCLUDED.body, created_at = EXCLUDED.created_at
  `, [kind, prefix, source, JSON.stringify(records)]);
  return rowCount ?? 0;
}

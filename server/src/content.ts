import { db } from "./db.ts";
import { normalizeHtml, renderMarkdown } from "./markdown.ts";

const allPagesQuery = `
  SELECT 'local:' || slug AS id, space_key AS scope, title, body AS markdown, NULL::text AS storage, NULL::text AS parent_id, ARRAY[]::text[] AS ancestors
  FROM pages
  UNION ALL
  SELECT 'confluence:' || source_instance || ':' || upstream_id, scope, title, normalized_markdown, body,
    CASE WHEN parent_id IS NOT NULL THEN 'confluence:' || source_instance || ':' || parent_id END,
    ARRAY(SELECT 'confluence:' || source_instance || ':' || (ancestor->>'id')
          FROM jsonb_array_elements(COALESCE(metadata->'ancestors', '[]'::jsonb)) ancestor)
  FROM imported_records WHERE source = 'confluence'
`;

const pagesQuery = `
  SELECT page.* FROM (${allPagesQuery}) page
  WHERE NOT EXISTS (SELECT FROM page_trash WHERE page_id = page.id)
`;

export async function prepareContent() {
  await db.query(`
    ALTER TABLE imported_records ADD COLUMN IF NOT EXISTS normalized_markdown text;
    CREATE TABLE IF NOT EXISTS page_versions (
      page_id text NOT NULL,
      version integer NOT NULL,
      title text NOT NULL,
      markdown text NOT NULL,
      published_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (page_id, version)
    )
  `);
}

export async function normalizeImported() {
  const { rows } = await db.query(`
    SELECT source_instance, upstream_id, body FROM imported_records
    WHERE source = 'confluence' AND normalized_markdown IS NULL
    ORDER BY source_instance, upstream_id LIMIT 25
  `);
  let normalized = 0;
  for (const row of rows) {
    const result = await db.query(`
      UPDATE imported_records SET normalized_markdown = $1
      WHERE source = 'confluence' AND source_instance = $2 AND upstream_id = $3
        AND body = $4 AND normalized_markdown IS NULL
    `, [normalizeHtml(row.body), row.source_instance, row.upstream_id, row.body]);
    normalized += result.rowCount ?? 0;
  }
  return { normalized, more: rows.length === 25 };
}

export async function browseContent(view: string, offset: number, scope: string) {
  if (view === "projects") {
    const { rows } = await db.query(
      "SELECT scope, scope AS title, source FROM imported_records WHERE source = 'jira' GROUP BY scope, source ORDER BY scope LIMIT 101 OFFSET $1",
      [offset],
    );
    return rows;
  }
  if (view === "spaces") {
    const { rows } = await db.query(`
      SELECT key AS scope, name AS title, category AS source FROM spaces
      UNION ALL
      SELECT scope, scope, source FROM imported_records WHERE source = 'confluence' GROUP BY scope, source
      ORDER BY 2, 3 LIMIT 101 OFFSET $1
    `, [offset]);
    return rows;
  }
  if (view === "issues") {
    const { rows } = await db.query(`
      SELECT 'local:' || key AS id, key, space_key AS scope, title, status, '' AS body, 'local' AS source FROM issues
      WHERE ($2 = '' OR space_key = $2)
      UNION ALL
      SELECT 'jira:' || source_instance || ':' || upstream_id, record_key, scope, title, status, left(body, 4000), source
      FROM imported_records WHERE source = 'jira' AND ($2 = '' OR scope = $2)
      ORDER BY scope, key, id LIMIT 101 OFFSET $1
    `, [offset, scope]);
    return rows;
  }
  const { rows } = await db.query(`
    SELECT page.id, page.scope, COALESCE(latest.title, page.title) AS title, COALESCE(latest.version, 0) AS version
    FROM (${pagesQuery}) page
    LEFT JOIN LATERAL (
      SELECT title, version FROM page_versions WHERE page_id = page.id ORDER BY version DESC LIMIT 1
    ) latest ON true
    WHERE ($2 = '' OR page.scope = $2)
    ORDER BY page.scope, title, page.id LIMIT 101 OFFSET $1
  `, [offset, scope]);
  return rows;
}

export async function browsePageTree(scope: string, parent: string, offset: number) {
  const { rows } = await db.query(`
    WITH outline AS MATERIALIZED (
      SELECT page.id, page.scope, page.parent_id, COALESCE(latest.title, page.title) AS title
      FROM (${pagesQuery}) page
      LEFT JOIN LATERAL (
        SELECT title FROM page_versions WHERE page_id = page.id ORDER BY version DESC LIMIT 1
      ) latest ON true
      WHERE $1 = '' OR page.scope = $1
    ), branches AS (
      SELECT node.*, CASE WHEN ancestor.id IS NULL OR ancestor.id = node.id THEN NULL ELSE ancestor.id END AS parent
      FROM outline node LEFT JOIN outline ancestor ON ancestor.id = node.parent_id
    ), counts AS (
      SELECT parent, count(*)::integer AS child_count FROM branches WHERE parent IS NOT NULL GROUP BY parent
    )
    SELECT node.id, node.scope, node.title, COALESCE(counts.child_count, 0) AS child_count
    FROM branches node LEFT JOIN counts ON counts.parent = node.id
    WHERE node.parent IS NOT DISTINCT FROM NULLIF($2, '')
    ORDER BY lower(node.title), node.id LIMIT 101 OFFSET $3
  `, [scope, parent, offset]);
  return { rows: rows.slice(0, 100), nextOffset: rows.length > 100 ? offset + 100 : null };
}


function baselineMarkdown(page: { markdown: string | null; storage: string | null }) {
  return page.markdown ?? normalizeHtml(page.storage ?? "");
}

async function sourcePage(client: Pick<typeof db, "query">, id: string) {
  const { rows } = await client.query(`SELECT * FROM (${pagesQuery}) page WHERE id = $1`, [id]);
  return rows[0];
}

export async function readPage(id: string, version: number | null) {
  const page = await sourcePage(db, id);
  if (!page) return null;
  const { rows: versions } = await db.query(`
    SELECT version, title, published_at FROM page_versions WHERE page_id = $1 ORDER BY version DESC
  `, [id]);
  const selected = version ?? versions[0]?.version ?? 0;
  if (selected === 0) {
    if (versions.length) return null;
    const markdown = baselineMarkdown(page);
    return { id, scope: page.scope, ancestors: page.ancestors, title: page.title, markdown, html: renderMarkdown(markdown), version: 0, latest: 0, versions };
  }
  const { rows: [revision] } = await db.query(`
    SELECT title, markdown FROM page_versions WHERE page_id = $1 AND version = $2
  `, [id, selected]);
  if (!revision) return null;
  return { id, scope: page.scope, ancestors: page.ancestors, title: revision.title, markdown: revision.markdown, html: renderMarkdown(revision.markdown), version: selected, latest: versions[0]?.version ?? 0, versions };
}

export async function publishPage(id: string, expected: number, title: string, html: string, format = "html", allowedScope?: string, draftRevision?: number) {
  const markdown = format === "markdown" ? html : normalizeHtml(html);
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [id]);
    const page = await sourcePage(client, id);
    if (!page || (allowedScope !== undefined && page.scope !== allowedScope)) return { status: 404, body: { error: "Page not found." } };
    const { rows: [latest] } = await client.query(`
      SELECT version FROM page_versions WHERE page_id = $1 ORDER BY version DESC LIMIT 1
    `, [id]);
    const current = latest?.version ?? 0;
    if (expected !== current) return { status: 409, body: { error: "A newer version was published. Open it before publishing again." } };
    const { rows: [sharedDraft] } = await client.query("SELECT revision FROM page_drafts WHERE page_id = $1", [id]);
    if (sharedDraft && sharedDraft.revision !== draftRevision) {
      return { status: 409, body: { error: "The shared draft changed. Review the latest draft before publishing." } };
    }

    if (!current) {
      await client.query(`
        INSERT INTO page_versions (page_id, version, title, markdown) VALUES ($1, 1, $2, $3)
      `, [id, page.title, baselineMarkdown(page)]);
    }
    const version = current ? current + 1 : 2;
    await client.query(`
      INSERT INTO page_versions (page_id, version, title, markdown) VALUES ($1, $2, $3, $4)
    `, [id, version, title, markdown]);
    await client.query("COMMIT");
    return { status: 200, body: { version } };
  } finally {
    try { await client.query("ROLLBACK"); }
    finally { client.release(); }
  }
}

export async function pageScope(id: string) {
  const { rows: [page] } = await db.query(`SELECT scope FROM (${pagesQuery}) page WHERE id = $1`, [id]);
  return page?.scope ?? null;
}

export async function trashContents(scope: string) {
  const { rows } = await db.query(`
    SELECT page.id, COALESCE(latest.title, page.title) AS title, trash.deleted_at
    FROM page_trash trash JOIN (${allPagesQuery}) page ON page.id = trash.page_id
    LEFT JOIN LATERAL (
      SELECT title FROM page_versions WHERE page_id = page.id ORDER BY version DESC LIMIT 1
    ) latest ON true
    WHERE page.scope = $1 ORDER BY trash.deleted_at DESC LIMIT 100
  `, [scope]);
  return rows;
}

export async function changeTrash(scope: string, id: string, restore: boolean) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [id]);
    const { rowCount } = await client.query(
      `SELECT 1 FROM (${allPagesQuery}) page WHERE id = $1 AND scope = $2`,
      [id, scope],
    );
    if (rowCount) {
      await client.query(restore
        ? "DELETE FROM page_trash WHERE page_id = $1"
        : "INSERT INTO page_trash (page_id) VALUES ($1) ON CONFLICT DO NOTHING", [id]);
    }
    await client.query("COMMIT");
    return Boolean(rowCount);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

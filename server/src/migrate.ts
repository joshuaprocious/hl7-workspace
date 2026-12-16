import { db } from "./db.ts";
import { prepareImports } from "./tooling/import.ts";
import { prepareContent } from "./content.ts";
import { prepareSpaceAccess } from "./space-access.ts";
import { prepareDiscussions } from "./discussions.ts";
import { prepareIssueFields } from "./issue-fields.ts";
import { prepareDrafts } from "./drafts.ts";

export async function migrateWorkspace() {
  const guard = await db.connect();
  try {
    await guard.query("SELECT pg_advisory_lock(hashtextextended('workspace-schema', 0))");
    await db.query(`
      CREATE EXTENSION IF NOT EXISTS vector;
      CREATE TABLE IF NOT EXISTS spaces (
        key text PRIMARY KEY, name text NOT NULL, category text NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pages (
        slug text PRIMARY KEY, space_key text NOT NULL REFERENCES spaces(key),
        title text NOT NULL, body text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS issues (
        key text PRIMARY KEY, space_key text NOT NULL REFERENCES spaces(key),
        title text NOT NULL, status text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS workspace_schema_releases (
        version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
      );
    `);
    const { rowCount } = await db.query("SELECT 1 FROM workspace_schema_releases WHERE version = 1");
    if (rowCount) return;
    await prepareImports();
    await prepareContent();
    await prepareSpaceAccess();
    await prepareDiscussions();
    await prepareIssueFields();
    await prepareDrafts();
    await db.query("INSERT INTO workspace_schema_releases (version) VALUES (1)");
  } finally {
    await guard.query("SELECT pg_advisory_unlock(hashtextextended('workspace-schema', 0))").catch(() => {});
    guard.release();
  }
}

if (import.meta.main) {
  try { await migrateWorkspace(); }
  finally { await db.end(); }
}

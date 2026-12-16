import { pathToFileURL } from "node:url";
import { db } from "../db.ts";

export async function seedDemo() {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const spaces = await client.query(`
      INSERT INTO spaces (key, name, category) VALUES
        ('INFRA', 'Standards Infrastructure', 'Work group'),
        ('UTG', 'Terminology Governance', 'Governance')
      ON CONFLICT (key) DO NOTHING
    `);
    const pages = await client.query(`
      INSERT INTO pages (slug, space_key, title, body) VALUES
        ('demo-infra-charter', 'INFRA', 'Working group charter',
         'Purpose, scope, and responsibilities for the example infrastructure group.'),
        ('demo-utg-release-notes', 'UTG', 'Release planning notes',
         'Track terminology changes and decisions for the next example release.')
      ON CONFLICT (slug) DO NOTHING
    `);
    const issues = await client.query(`
      INSERT INTO issues (key, space_key, title, status) VALUES
        ('INFRA-1', 'INFRA', 'Review feedback intake guidance', 'In review'),
        ('UTG-1', 'UTG', 'Prepare the next terminology release', 'Open')
      ON CONFLICT (key) DO NOTHING
    `);
    await client.query("COMMIT");
    return { spaces: spaces.rowCount, pages: pages.rowCount, issues: issues.rowCount };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(await seedDemo());
  } finally {
    await db.end();
  }
}

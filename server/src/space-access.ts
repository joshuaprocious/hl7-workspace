import { createHash, randomBytes } from "node:crypto";
import { db } from "./db.ts";

const digestToken = (token: string) => createHash("sha256").update(token).digest("hex");

export async function prepareSpaceAccess() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS space_policies (
      scope text PRIMARY KEY,
      public_demo boolean NOT NULL DEFAULT false
    );
    CREATE TABLE IF NOT EXISTS space_grants (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scope text NOT NULL,
      label text NOT NULL,
      role text NOT NULL CHECK (role IN ('reader', 'editor')),
      token_digest text UNIQUE NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      revoked_at timestamptz
    );
    CREATE TABLE IF NOT EXISTS page_trash (
      page_id text PRIMARY KEY,
      deleted_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

export async function findSpaceGrant(token: string) {
  if (!/^ws_[a-f0-9]{64}$/.test(token)) return null;
  const { rows: [grant] } = await db.query(
    "SELECT scope, role, label FROM space_grants WHERE token_digest = $1 AND revoked_at IS NULL",
    [digestToken(token)],
  );
  return grant ?? null;
}

export async function spaceSettings(scope: string) {
  const { rows: [space] } = await db.query(`
    SELECT
      EXISTS (SELECT FROM spaces WHERE key = $1) AS local,
      EXISTS (SELECT FROM imported_records WHERE scope = $1 AND source = 'confluence') AS imported,
      COALESCE((SELECT public_demo FROM space_policies WHERE scope = $1), true) AS public_demo
  `, [scope]);
  if (!space.local && !space.imported) return null;
  const { rows: grants } = await db.query(
    "SELECT id, label, role, created_at FROM space_grants WHERE scope = $1 AND revoked_at IS NULL ORDER BY created_at DESC",
    [scope],
  );
  return { ...space, grants };
}

export async function setSpaceVisibility(scope: string, publicDemo: boolean) {
  await db.query(`
    INSERT INTO space_policies (scope, public_demo) VALUES ($1, $2)
    ON CONFLICT (scope) DO UPDATE SET public_demo = EXCLUDED.public_demo
  `, [scope, publicDemo]);
}

export async function grantSpaceAccess(scope: string, label: string, role: "reader" | "editor") {
  const token = "ws_" + randomBytes(32).toString("hex");
  const { rows: [grant] } = await db.query(`
    INSERT INTO space_grants (scope, label, role, token_digest) VALUES ($1, $2, $3, $4)
    RETURNING id, label, role, created_at
  `, [scope, label, role, digestToken(token)]);
  return { ...grant, token };
}

export async function revokeSpaceAccess(scope: string, id: string) {
  const result = await db.query(
    "UPDATE space_grants SET revoked_at = now() WHERE scope = $1 AND id::text = $2 AND revoked_at IS NULL",
    [scope, id],
  );
  return Boolean(result.rowCount);
}

import * as Y from "yjs";
import { db } from "./db.ts";

const maxDraftBytes = 750_000;

export async function prepareDrafts() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS page_drafts (
      page_id text PRIMARY KEY,
      epoch uuid NOT NULL DEFAULT gen_random_uuid(),
      revision integer NOT NULL DEFAULT 1,
      state bytea NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

function serialize(draft: { epoch: string; revision: number; state: Buffer }, since?: number) {
  return {
    epoch: draft.epoch,
    revision: draft.revision,
    state: since === draft.revision ? null : draft.state.toString("base64"),
  };
}

export async function readDraft(pageId: string, since?: number) {
  const { rows: [draft] } = await db.query("SELECT epoch, revision, state FROM page_drafts WHERE page_id = $1", [pageId]);
  return draft ? serialize(draft, since) : null;
}

export async function writeDraft(pageId: string, input: { update: string; epoch?: string; version?: number }) {
  if (!input.update || input.update.length > 1_000_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(input.update)) {
    return { status: 400, body: { error: "Invalid or oversized draft update." } };
  }
  const update = Buffer.from(input.update, "base64");
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [pageId]);
    const { rows: [trashed] } = await client.query("SELECT 1 FROM page_trash WHERE page_id = $1", [pageId]);
    if (trashed) return { status: 404, body: { error: "Page is in trash." } };
    const { rows: [draft] } = await client.query("SELECT epoch, revision, state FROM page_drafts WHERE page_id = $1", [pageId]);
    if (draft && !input.epoch) return { status: 200, body: serialize(draft) };
    if (input.epoch && draft?.epoch !== input.epoch) {
      return { status: 409, body: { error: "The draft identity changed. Reload the editor before syncing." } };
    }
    if (!draft) {
      const { rows: [page] } = await client.query("SELECT COALESCE(max(version), 0) AS version FROM page_versions WHERE page_id = $1", [pageId]);
      if (input.version !== page.version) return { status: 409, body: { error: "A newer page version is available. Reopen the editor." } };
    }
    let state: Buffer;
    const document = new Y.Doc();
    try {
      if (draft) Y.applyUpdate(document, draft.state);
      Y.applyUpdate(document, update);
      if (document.store.pendingStructs || document.store.pendingDs) {
        return { status: 409, body: { error: "This update is missing earlier draft changes. Reopen the editor to recover the local draft." } };
      }
      state = Buffer.from(Y.encodeStateAsUpdate(document));
    } catch {
      return { status: 400, body: { error: "The draft update could not be decoded." } };
    } finally { document.destroy(); }
    if (state.length > maxDraftBytes) return { status: 413, body: { error: "The shared draft has reached its storage limit." } };
    if (draft && state.equals(draft.state)) return { status: 200, body: serialize(draft) };
    const { rows: [saved] } = await client.query(`
      INSERT INTO page_drafts (page_id, state) VALUES ($1, $2)
      ON CONFLICT (page_id) DO UPDATE SET state = EXCLUDED.state,
        revision = page_drafts.revision + 1, updated_at = now()
      RETURNING epoch, revision, state
    `, [pageId, state]);
    await client.query("COMMIT");
    return { status: 200, body: serialize(saved) };
  } finally {
    try { await client.query("ROLLBACK"); }
    finally { client.release(); }
  }
}

import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { db } from "../db.ts";
import { saveImportedComments, type ImportedComment } from "../discussions.ts";
import { normalizeHtml } from "../markdown.ts";

const sources = {
  confluence: { name: "Confluence", env: "CONFLUENCE" },
  jira: { name: "Jira", env: "JIRA" },
} as const;

type Source = keyof typeof sources;
type Entity = {
  id: string;
  key: string;
  title: string;
  body: string;
  status: string;
  parentId: string | null;
  metadata: SourceObject;
};
type ImportResult = { found: number; saved: number; commentsSaved: number; issueMetadataAvailable: number; nextOffset: number | null; sample: { key: string; title: string }[] };
type SourceObject = Record<string, any>;

type ImportJob = {
  id: string; source: Source; scope: string; start_offset: number; maximum: number; save: boolean;
  status: "queued" | "running" | "complete" | "failed";
};

export async function importStatus(id?: string) {
  const { rows: [job] } = await db.query(`
    SELECT id, source, scope, status, result, error FROM import_jobs
    WHERE ($1::text IS NULL OR id::text = $1) ORDER BY created_at DESC, id DESC LIMIT 1
  `, [id ?? null]);
  return job ?? null;
}

export function startImportWorker() {
  let stopping = false;
  let wake: (() => void) | undefined;
  const finished = (async () => {
    while (!stopping) {
      try {
        if (await workOne(() => stopping)) continue;
      } catch (error) {
        console.error("Import worker database operation failed", error instanceof Error ? error.name : "unknown");
      }
      if (!stopping) await new Promise<void>(resolve => {
        const timer = setTimeout(() => { wake = undefined; resolve(); }, 900);
        wake = () => { clearTimeout(timer); wake = undefined; resolve(); };
      });
    }
  })();
  return { stop() { stopping = true; wake?.(); return finished; } };
}

async function workOne(stopping: () => boolean) {
  const client = await db.connect();
  const connectionError = (error: Error) => console.error("Import worker lost its job connection", error.name);
  client.on("error", connectionError);
  let connectionFailed = false;
  try {
    const { rows: candidates } = await client.query<ImportJob>(`
      SELECT * FROM import_jobs WHERE status IN ('queued', 'running')
      ORDER BY created_at, id LIMIT 100
    `);
    for (const candidate of candidates) {
      if (stopping()) return false;
      const { rows: [lock] } = await client.query(
        "SELECT pg_try_advisory_lock(hashtextextended('workspace-import:' || $1, 0)) AS acquired", [candidate.id],
      );
      if (!lock.acquired) continue;
      try {
        if (stopping()) return false;
        const { rows: [job] } = await client.query<ImportJob>(`
          UPDATE import_jobs SET status = 'running', started_at = now()
          WHERE id = $1 AND status IN ('queued', 'running') RETURNING *
        `, [candidate.id]);
        if (!job) continue;
        try {
          const destination = connector(job.source);
          const result = await runImport(job.source, job.scope, job.start_offset, job.maximum, job.save, destination, client, job.id);
          return Boolean(result);
        } catch (error) {
          const failure = error as Error & { code?: string };
          console.error("Source import failed", job.source, failure.code ?? failure.name);
          await client.query(
            "UPDATE import_jobs SET status = 'failed', error = $2, ended_at = now() WHERE id = $1 AND status = 'running'",
            [job.id, failure.code ? "The import could not be saved. Check the worker logs." : failure.message],
          );
          return true;
        }
      } finally {
        await client.query("SELECT pg_advisory_unlock(hashtextextended('workspace-import:' || $1, 0))", [candidate.id]);
      }
    }
    return false;
  } catch (error) {
    connectionFailed = true;
    throw error;
  } finally {
    client.removeListener("error", connectionError);
    client.release(connectionFailed);
  }
}


function connector(source: Source) {
  const { name, env } = sources[source];
  const address = process.env[env + "_BASE_URL"]?.trim();
  const token = process.env[env + "_PAT"]?.trim();
  if (!address || !token) throw new Error(name + " URL and PAT must be configured.");
  let base: URL;
  try {
    base = new URL(address);
    if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) throw new Error();
  } catch {
    throw new Error(name + " base URL must be an HTTPS URL with an optional application path.");
  }
  base.pathname = base.pathname.replace(/\/+$/, "");
  return { name, base, token };
}

async function readPage(connection: ReturnType<typeof connector>, endpoint: string, params: Record<string, string>) {
  const url = new URL(connection.base.href);
  url.pathname = connection.base.pathname.replace(/\/$/, "") + endpoint;
  url.search = new URLSearchParams(params).toString();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(url, {
        headers: { Accept: "application/json", Authorization: "Bearer " + connection.token },
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new Error(connection.name + " could not be reached within the request deadline. Check the URL and network.");
    }
    if (response.ok && response.headers.get("content-type")?.includes("application/json")) {
      try { return await response.json() as SourceObject; }
      catch { throw new Error(connection.name + " returned invalid JSON."); }
    }
    await response.body?.cancel();
    if ([429, 502, 503, 504].includes(response.status) && attempt < 2) {
      const retry = Number(response.headers.get("retry-after")) || (attempt + 1);
      if (retry <= 30) {
        await new Promise(resolve => setTimeout(resolve, Math.max(1, retry) * 1000));
        continue;
      }
    }
    throw new Error(connection.name + " returned HTTP " + response.status + " or a non-JSON response. Check the base URL, PAT, and scope permissions.");
  }
  throw new Error(connection.name + " did not return data.");
}

function validTimestamp(value: unknown) {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
}

function commentText(body: unknown): string {
  if (typeof body === "string") return body;
  if (!body || typeof body !== "object") return "";
  const node = body as SourceObject;
  if (typeof node.text === "string") return node.text;
  if (node.type === "hardBreak") return "\n";
  if (!Array.isArray(node.content)) return "";
  return node.content.map(commentText).join(["paragraph", "heading"].includes(node.type) ? "" : "\n");
}

async function readConfluenceComments(connection: ReturnType<typeof connector>, subject: string) {
  const queue = [{ id: subject, parent: null as string | null }];
  const records = new Map<string, ImportedComment>();
  for (const node of queue) {
    let offset = 0;
    while (true) {
      const page = await readPage(connection, "/rest/api/content/" + encodeURIComponent(node.id) + "/child/comment", {
        start: String(offset), limit: "100", depth: "root", expand: "body.storage,history,version,children.comment",
      });
      if (!Array.isArray(page.results)) throw new Error("Confluence returned an unexpected comment page.");
      const previous = records.size;
      for (const comment of page.results) {
        const id = String(comment.id ?? "");
        if (!id || id === subject || records.has(id)) continue;
        if (typeof comment.body?.storage?.value !== "string") throw new Error("Confluence omitted a comment body.");
        const author = comment.history?.createdBy ?? comment.version?.by;
        records.set(id, {
          subject, id, parent: node.parent, author: author?.displayName ?? author?.username ?? "Confluence user",
          body: normalizeHtml(comment.body.storage.value), created: validTimestamp(comment.history?.createdDate ?? comment.version?.when),
        });
        const children = comment.children?.comment;
        if (!children || children.size !== 0 || children._links?.next) queue.push({ id, parent: id });
        if (records.size > 5000) throw new Error("A Confluence page exceeded 5,000 comments. No records were saved for this batch.");
      }
      if (!page._links?.next) break;
      if (records.size === previous || (page.start !== undefined && page.start !== offset)) {
        throw new Error("Confluence returned a repeated comment page.");
      }
      offset += page.results.length;
    }
  }
  return [...records.values()];
}

async function readJiraComments(connection: ReturnType<typeof connector>, subject: string) {
  const records = new Map<string, ImportedComment>();
  let offset = 0;
  while (true) {
    const page = await readPage(connection, "/rest/api/2/issue/" + encodeURIComponent(subject) + "/comment", {
      startAt: String(offset), maxResults: "100",
    });
    if (!Array.isArray(page.comments) || !Number.isInteger(page.total)) throw new Error("Jira returned an unexpected comment page.");
    const previous = records.size;
    for (const comment of page.comments) {
      const id = String(comment.id ?? "");
      if (!id) throw new Error("Jira omitted a comment ID.");
      const parent = String(comment.parentId ?? comment.parentCommentId ?? comment.parent?.id ?? "");
      records.set(id, {
        subject, id, parent: parent && parent !== id ? parent : null,
        author: comment.author?.displayName ?? comment.author?.name ?? "Jira user",
        body: commentText(comment.body), created: validTimestamp(comment.created),
      });
      if (records.size > 5000) throw new Error("A Jira issue exceeded 5,000 comments. No records were saved for this batch.");
    }
    offset += page.comments.length;
    if (offset >= page.total) break;
    if (records.size === previous) throw new Error("Jira returned an empty or repeated comment page.");
  }
  return [...records.values()];
}

async function jiraCreateFields(connection: ReturnType<typeof connector>, scope: string, issueType: string) {
  const fields: Record<string, { label: string; required: boolean | null; schema: unknown }> = {};
  const add = (key: string, field: SourceObject) => {
    if (key) fields[key] = { label: field.name ?? key, required: typeof field.required === "boolean" ? field.required : null, schema: field.schema ?? null };
  };
  try {
    let offset = 0;
    while (true) {
      const page = await readPage(connection, "/rest/api/2/issue/createmeta/" + encodeURIComponent(scope) + "/issuetypes/" + encodeURIComponent(issueType), {
        startAt: String(offset), maxResults: "100",
      });
      const entries = page.values ?? page.fields;
      if (!Array.isArray(entries)) throw new Error("Unknown Jira create metadata response.");
      for (const field of entries) add(field.fieldId ?? field.key ?? field.id ?? "", field);
      offset += entries.length;
      if (page.total === undefined || offset >= page.total) return fields;
      if (!entries.length || offset > 5000) throw new Error("Invalid Jira create metadata pagination.");
    }
  } catch {
    try {
      const legacy = await readPage(connection, "/rest/api/2/issue/createmeta", {
        projectKeys: scope, issuetypeIds: issueType, expand: "projects.issuetypes.fields",
      });
      const result = legacy.projects?.find((entry: SourceObject) => entry.key === scope)
        ?.issuetypes?.find((entry: SourceObject) => String(entry.id) === issueType)?.fields;
      if (!result || typeof result !== "object" || Array.isArray(result)) return null;
      for (const [key, field] of Object.entries(result as Record<string, SourceObject>)) add(key, field);
      return fields;
    } catch { return null; }
  }
}


async function captureJiraMetadata(connection: ReturnType<typeof connector>, record: Entity) {
  const jira = record.metadata.jira;
  try {
    const result = await readPage(connection, "/rest/api/2/issue/" + encodeURIComponent(record.id) + "/editmeta", {});
    if (!result.fields || typeof result.fields !== "object" || Array.isArray(result.fields)) return;
    jira.editFields = Object.fromEntries(Object.entries(result.fields as Record<string, SourceObject>).map(([key, field]) => [
      key, { label: field.name ?? key, required: typeof field.required === "boolean" ? field.required : null, schema: field.schema ?? null },
    ]));
    jira.editMetadata = "available";
  } catch {
    // A read-only PAT can see the issue but lack access to its edit screen.
    jira.editMetadata = "unavailable";
  }
}


function convert(source: Source, item: SourceObject, catalogs: SourceObject): Entity {
  if (source === "confluence") {
    if (typeof item.body?.storage?.value !== "string" || !Array.isArray(item.ancestors)) {
      throw new Error("Confluence did not return expanded page content and ancestry.");
    }
    return {
      id: String(item.id ?? ""), key: String(item.id ?? ""), title: item.title,
      body: item.body.storage.value, status: item.status ?? "current",
      parentId: item.ancestors.at(-1)?.id?.toString() ?? null,
      metadata: { ancestors: item.ancestors.map(({ id, title }) => ({ id, title })), version: item.version?.number, updated: item.version?.when },
    };
  }
  return {
    id: String(item.id ?? ""), key: item.key, title: item.fields?.summary,
    body: typeof item.fields?.description === "string" ? item.fields.description : JSON.stringify(item.fields?.description ?? ""),
    status: item.fields?.status?.name ?? "Unknown", parentId: item.fields?.parent?.id?.toString() ?? null,
    metadata: { type: item.fields?.issuetype?.name, parentKey: item.fields?.parent?.key, created: item.fields?.created, updated: item.fields?.updated, jira: { values: item.fields ?? {}, names: catalogs.names ?? {}, schemas: catalogs.schema ?? {}, editMetadata: "unavailable" } },
  };
}

async function fetchRecords(source: Source, scope: string, offset: number, maximum: number, connection: ReturnType<typeof connector>) {
  const records = new Map<string, Entity>();
  let nextOffset: number | null = offset;
  while (nextOffset !== null && records.size < maximum) {
    const size = Math.min(25, maximum - records.size);
    const page = source === "confluence"
      ? await readPage(connection, "/rest/api/content", {
        spaceKey: scope, type: "page", status: "current", start: String(nextOffset),
        limit: String(size), expand: "body.storage,ancestors,version",
      })
      : await readPage(connection, "/rest/api/2/search", {
        jql: 'project = "' + scope + '" ORDER BY key ASC', startAt: String(nextOffset),
        maxResults: String(size), fields: "*all,-comment,-worklog", expand: "names,schema",
      });
    const items = source === "confluence" ? page.results : page.issues;
    if (!Array.isArray(items)) throw new Error(connection.name + " returned an unexpected response.");
    const reportedOffset = source === "confluence" ? page.start : page.startAt;
    if (reportedOffset !== undefined && reportedOffset !== nextOffset) throw new Error(connection.name + " returned an unexpected page offset.");
    const previousCount = records.size;
    for (const item of items.slice(0, size)) {
      const record = convert(source, item, page);
      if (!record.id || !record.key || typeof record.title !== "string") throw new Error(connection.name + " returned a record with missing identifiers or title.");
      records.set(record.id, record);
    }
    if (items.length && records.size === previousCount) throw new Error(connection.name + " returned a repeated page.");
    const advancedOffset: number = nextOffset + Math.min(items.length, size);
    const hasMore = items.length > size || (source === "confluence" ? Boolean(page._links?.next) : advancedOffset < page.total);
    nextOffset = items.length && hasMore ? advancedOffset : null;
  }
  return { records: Array.from(records.values()), nextOffset };
}

export async function prepareImports() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS imported_records (
      source text NOT NULL,
      source_instance text NOT NULL,
      upstream_id text NOT NULL,
      scope text NOT NULL,
      record_key text NOT NULL,
      title text NOT NULL,
      body text NOT NULL,
      status text NOT NULL,
      parent_id text,
      metadata jsonb NOT NULL,
      imported_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (source, source_instance, upstream_id)
    );
    CREATE TABLE IF NOT EXISTS import_jobs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      source text NOT NULL,
      scope text NOT NULL,
      start_offset integer NOT NULL,
      maximum integer NOT NULL,
      save boolean NOT NULL,
      status text NOT NULL DEFAULT 'queued',
      result jsonb,
      error text,
      created_at timestamptz NOT NULL DEFAULT now(),
      started_at timestamptz,
      ended_at timestamptz
    );
    CREATE UNIQUE INDEX IF NOT EXISTS import_jobs_one_active_scope ON import_jobs (source, scope)
      WHERE status IN ('queued', 'running');
    CREATE INDEX IF NOT EXISTS import_jobs_pending ON import_jobs (created_at, id)
      WHERE status IN ('queued', 'running');

  `);
}

async function runImport(source: Source, scope: string, offset: number, maximum: number, save: boolean, connection: ReturnType<typeof connector>, client: PoolClient, jobId: string): Promise<ImportResult> {
  const { records, nextOffset } = await fetchRecords(source, scope, offset, maximum, connection);
  let saved = 0;
  let commentsSaved = 0;
  let issueMetadataAvailable = 0;
  if (save && records.length) {
    const sourceInstance = createHash("sha256").update(connection.base.href).digest("hex");
    const comments: ImportedComment[] = [];
    const createFieldsByType = new Map<string, Awaited<ReturnType<typeof jiraCreateFields>>>();
    for (const record of records) {
      if (source === "jira") {
        comments.push(...await readJiraComments(connection, record.id));
        await captureJiraMetadata(connection, record);
        const issueType = String(record.metadata.jira.values.issuetype?.id ?? "");
        if (issueType && !createFieldsByType.has(issueType)) {
          createFieldsByType.set(issueType, await jiraCreateFields(connection, scope, issueType));
        }
        record.metadata.jira.createFields = createFieldsByType.get(issueType) ?? null;
        if (record.metadata.jira.editMetadata === "available" || record.metadata.jira.createFields) issueMetadataAvailable += 1;
      } else {
        comments.push(...await readConfluenceComments(connection, record.id));
      }
      if (comments.length > 20_000) throw new Error("This batch exceeded 20,000 comments. Reduce the record limit and retry.");
    }
    await client.query("BEGIN");
    try {
      const result = await client.query(`
      INSERT INTO imported_records (source, source_instance, upstream_id, scope, record_key, title, body, status, parent_id, metadata, normalized_markdown)
      SELECT $1, $2, record.id, $3, record.key, record.title, record.body, record.status, record."parentId", record.metadata, record.markdown
      FROM jsonb_to_recordset($4::jsonb) AS record (
        id text, key text, title text, body text, status text, "parentId" text, metadata jsonb, markdown text
      )
      ON CONFLICT (source, source_instance, upstream_id) DO UPDATE SET
        scope = EXCLUDED.scope, record_key = EXCLUDED.record_key, title = EXCLUDED.title,
        body = EXCLUDED.body, status = EXCLUDED.status, parent_id = EXCLUDED.parent_id,
        metadata = EXCLUDED.metadata, normalized_markdown = EXCLUDED.normalized_markdown, imported_at = now()
    `, [source, sourceInstance, scope, JSON.stringify(records.map(record => ({ ...record, markdown: source === "confluence" ? normalizeHtml(record.body) : null })))]);
      saved = result.rowCount ?? 0;
      commentsSaved = await saveImportedComments(client, source, sourceInstance, comments);
      const completed = summary();
      await complete(completed);
      await client.query("COMMIT");
      return completed;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }
  const result = summary();
  await complete(result);
  return result;

  function summary(): ImportResult {
    return { found: records.length, saved, commentsSaved, issueMetadataAvailable, nextOffset, sample: records.slice(0, 10).map(({ key, title }) => ({ key, title })) };
  }

  async function complete(result: ImportResult) {
    await client.query("UPDATE import_jobs SET status = 'complete', result = $2::jsonb, ended_at = now() WHERE id = $1", [jobId, JSON.stringify(result)]);
  }
}

export async function startImport(params: URLSearchParams) {
  const source = params.get("source");
  const scope = params.get("scope")?.trim().toUpperCase() ?? "";
  const offset = Number(params.get("offset") ?? "0");
  const maximum = Number(params.get("limit") ?? "50");
  if ((source !== "confluence" && source !== "jira") || !/^[A-Z0-9_~-]{1,64}$/.test(scope) ||
    !Number.isInteger(offset) || offset < 0 || offset > 1_000_000 || !Number.isInteger(maximum) || maximum < 1 || maximum > 500) {
    return { status: 400, body: { error: "Choose a valid source and scope, an offset from 0 to 1,000,000, and a limit from 1 to 500." } };
  }
  try { connector(source); }
  catch (error) { return { status: 400, body: { error: (error as Error).message } }; }
  const { rows: [job] } = await db.query(`
    INSERT INTO import_jobs (source, scope, start_offset, maximum, save) VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (source, scope) WHERE status IN ('queued', 'running') DO NOTHING
    RETURNING id, status
  `, [source, scope, offset, maximum, params.get("mode") === "import"]);
  return job
    ? { status: 202, body: job }
    : { status: 409, body: { error: "This source and scope already have an active import." } };
}

export async function listImported() {
  const result = await db.query(`
    SELECT source, scope, record_key, title, status, parent_id, left(COALESCE(normalized_markdown, body), 4000) AS preview
    FROM imported_records ORDER BY imported_at DESC, source, record_key LIMIT 100
  `);
  return result.rows;
}

export async function discoverScopes(source: Source) {
  const connection = connector(source);
  const entries = new Map<string, { id: string; key: string; name: string }>();
  function add(items: unknown) {
    if (!Array.isArray(items)) throw new Error(connection.name + " returned an unexpected catalog.");
    for (const item of items) {
      if (typeof item?.key !== "string" || typeof item.name !== "string") {
        throw new Error(connection.name + " returned a catalog entry without a key or name.");
      }
      entries.set(item.key, { id: String(item.id ?? ""), key: item.key, name: item.name });
    }
  }
  if (source === "jira") {
    add(await readPage(connection, "/rest/api/2/project", {}));
  } else {
    let offset = 0;
    while (true) {
      const page = await readPage(connection, "/rest/api/space", { start: String(offset), limit: "100" });
      const countBeforePage = entries.size;
      add(page.results);
      if (!page._links?.next) break;
      if (entries.size === countBeforePage || (page.start !== undefined && page.start !== offset)) {
        throw new Error("Confluence returned a repeated or unexpected space catalog page.");
      }
      offset += page.results.length;
    }
  }
  return [...entries.values()].sort((first, second) => first.name.localeCompare(second.name) || first.key.localeCompare(second.key));
}

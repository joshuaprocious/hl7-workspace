import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { db } from "./db.ts";
import { seedDemo } from "./tooling/seed.ts";

import { discoverScopes, importStatus, listImported, startImport, startImportWorker } from "./tooling/import.ts";

import { normalizeHtml, renderMarkdown } from "./markdown.ts";
import { browseContent, browsePageTree, changeTrash, pageScope, trashContents, normalizeImported, publishPage, readPage } from "./content.ts";

import { findSpaceGrant, grantSpaceAccess, revokeSpaceAccess, setSpaceVisibility, spaceSettings } from "./space-access.ts";

import { addComment, readComments } from "./discussions.ts";
import { issueFields, issueRecord, jiraFieldLocations, jiraFieldProjects, jiraProjectFields, updateIssueMapping, updateProjectFieldMapping } from "./issue-fields.ts";

import { readDraft, writeDraft } from "./drafts.ts";

import { migrateWorkspace } from "./migrate.ts";

const adminToken = process.env.ADMIN_TOOLING_TOKEN || "";
const digest = (value: string) => createHash("sha256").update(value).digest();

function adminAuthorized(request: IncomingMessage) {
  const candidate = request.headers.authorization;
  return adminToken.length >= 32 && candidate?.startsWith("Bearer ") &&
    timingSafeEqual(digest(candidate.slice(7)), digest(adminToken));
}

async function smallJson(request: IncomingMessage, maximum = 128_000) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maximum) {
      request.resume();
      return null;
    }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { return null; }
}


async function pageInput(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 1_000_000) {
      request.resume();
      return null;
    }
    chunks.push(chunk);
  }
  try {
    const { title, html, version, format, draftRevision } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof title === "string" && title.trim() && title.length <= 300 &&
      typeof html === "string" && Number.isSafeInteger(version) && version >= 0 && version < 2147483647) {
      return { title: title.trim(), html, version, draftRevision, format: format === "markdown" ? "markdown" : "html" };
    }
  } catch {
    return null;
  }
  return null;
}


let draining = false;
const server = createServer(async (request, response) => {
  const send = (status: number, body: unknown) => {
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    response.end(JSON.stringify(body));
  };
  const { pathname: path, searchParams: params } = new URL(request.url ?? "/", "http://localhost");
  try {
    if ((path === "/api/health" || path === "/api/ready") && request.method === "GET") {
      if (draining) return send(503, { ready: false });
      const result = await db.query("SELECT EXISTS (SELECT FROM pg_extension WHERE extname = 'vector') AS vector");
      const vector = result.rows[0].vector;
      return send(vector ? 200 : 503, { database: true, vector });
    }
    if (path === "/api/workspace" && request.method === "GET") {
      const [spaces, pages, issues] = await Promise.all([
        db.query("SELECT * FROM spaces s WHERE NOT EXISTS (SELECT FROM space_policies p WHERE p.scope = s.key AND NOT p.public_demo) ORDER BY name LIMIT 100"),
        db.query("SELECT * FROM pages p WHERE NOT EXISTS (SELECT FROM space_policies s WHERE s.scope = p.space_key AND NOT s.public_demo) AND NOT EXISTS (SELECT FROM page_trash t WHERE t.page_id = 'local:' || p.slug) ORDER BY created_at DESC, slug LIMIT 100"),
        db.query("SELECT * FROM issues i WHERE NOT EXISTS (SELECT FROM space_policies p WHERE p.scope = i.space_key AND NOT p.public_demo) ORDER BY created_at DESC, key LIMIT 100"),
      ]);
      return send(200, { spaces: spaces.rows, pages: pages.rows, issues: issues.rows });
    }
    if (path === "/api/access" || path.startsWith("/api/admin/")) {
      const admin = adminAuthorized(request);
      const token = request.headers.authorization;
      const grant = !admin && token?.startsWith("Bearer ") ? await findSpaceGrant(token.slice(7)) : null;
      if (!admin && !grant) {
        if (adminToken.length < 32) return send(503, { error: "Set a tooling token of at least 32 characters." });
        return send(401, { error: "A valid workspace token is required." });
      }
      if (path === "/api/access" && request.method === "GET") {
        return send(200, admin ? { role: "admin" } : grant);
      }
      if (grant) {
        const readPages = path === "/api/admin/page-tree" && request.method === "GET";
        const pageAccess = path === "/api/admin/page" &&
          (request.method === "GET" || (request.method === "POST" && grant.role === "editor"));
        const preview = path === "/api/admin/page-preview" && request.method === "POST" && grant.role === "editor";
        const discussion = path === "/api/admin/discussion" && params.get("kind") === "page" &&
          (request.method === "GET" || (request.method === "POST" && grant.role === "editor"));
        const drafting = path === "/api/admin/page-draft" && grant.role === "editor";
        if (!readPages && !pageAccess && !preview && !discussion && !drafting) return send(403, { error: "This action requires workspace administrator access." });
        if (pageAccess && await pageScope(params.get("id") ?? "") !== grant.scope) {
          return send(404, { error: "Page not found." });
        }
      }
      if (admin && path.startsWith("/api/admin/space/")) {
        const scope = params.get("scope")?.trim() ?? "";
        if (!scope || scope.length > 128) return send(400, { error: "A space key is required." });
        const settings = await spaceSettings(scope);
        if (!settings) return send(404, { error: "Space not found." });
        if (path === "/api/admin/space/settings" && request.method === "GET") return send(200, settings);
        if (path === "/api/admin/space/settings" && request.method === "POST") {
          const visibility = params.get("public");
          if (!settings.local || (visibility !== "true" && visibility !== "false")) {
            return send(400, { error: "Public demo visibility is configurable for local spaces only." });
          }
          await setSpaceVisibility(scope, visibility === "true");
          return send(200, { saved: true });
        }
        if (path === "/api/admin/space/grants" && request.method === "POST") {
          const label = params.get("label")?.trim() ?? "";
          const role = params.get("role");
          if (!label || label.length > 100 || (role !== "reader" && role !== "editor")) {
            return send(400, { error: "Provide a label and choose Reader or Editor." });
          }
          return send(201, await grantSpaceAccess(scope, label, role));
        }
        if (path === "/api/admin/space/grants" && request.method === "DELETE") {
          return await revokeSpaceAccess(scope, params.get("id") ?? "")
            ? send(200, { revoked: true }) : send(404, { error: "Grant not found." });
        }
        if (path === "/api/admin/space/trash" && request.method === "GET") return send(200, await trashContents(scope));
        if (path === "/api/admin/space/trash" && request.method === "POST") {
          const id = params.get("id") ?? "";
          const action = params.get("action");
          if (!id || id.length > 256 || (action !== "trash" && action !== "restore")) {
            return send(400, { error: "Choose a page and a trash or restore action." });
          }
          return await changeTrash(scope, id, action === "restore")
            ? send(200, { saved: true }) : send(404, { error: "Page not found in this space." });
        }
      }

      if (path === "/api/admin/discussion") {
        const kind = params.get("kind");
        const subject = params.get("id") ?? "";
        const offset = Number(params.get("offset") ?? 0);
        if ((kind !== "page" && kind !== "issue") || !subject || subject.length > 256 ||
          !Number.isInteger(offset) || offset < 0 || offset > 1_000_000) {
          return send(400, { error: "Invalid discussion target or offset." });
        }
        const scope = kind === "page" ? await pageScope(subject) : (await issueRecord(subject))?.scope;
        if (!scope || (grant && grant.scope !== scope)) return send(404, { error: "Discussion target not found." });
        if (request.method === "GET") return send(200, await readComments(kind, subject, offset));
        if (request.method === "POST") {
          const input = await smallJson(request);
          const body = typeof input?.body === "string" ? input.body.trim() : "";
          const parent = input?.parent ?? null;
          if (!body || body.length > 10_000 || (parent !== null && (typeof parent !== "string" || parent.length > 256))) {
            return send(400, { error: "Enter a comment of 1 to 10,000 characters." });
          }
          const comment = await addComment(kind, subject, parent, grant?.label ?? "Workspace admin", body);
          return comment ? send(201, comment) : send(404, { error: "Parent comment is outside this discussion or no longer available." });
        }
      }
      if (path === "/api/admin/issue" && request.method === "GET") {
        const issue = await issueRecord(params.get("id") ?? "");
        if (!issue) return send(404, { error: "Issue not found." });
        const fields = issue.source_instance ? await issueFields(issue) : null;
        const { metadata, source_instance, ...record } = issue;
        return send(200, { ...record, fields });
      }
      if (path === "/api/admin/fields" || path === "/api/admin/fields/locations") {
        const instance = params.get("instance") ?? "";
        const project = params.get("project") ?? "";
        if (path === "/api/admin/fields" && request.method === "GET" && !instance && !project) {
          return send(200, await jiraFieldProjects());
        }
        if (!/^[a-f0-9]{64}$/.test(instance) || !/^[A-Z0-9_~-]{1,64}$/.test(project)) {
          return send(400, { error: "Choose an imported Jira project." });
        }
        if (path === "/api/admin/fields/locations" && request.method === "GET") {
          const field = params.get("field") ?? "";
          const offset = Number(params.get("offset") ?? "0");
          if (!field || field.length > 200 || !Number.isInteger(offset) || offset < 0 || offset > 1_000_000) {
            return send(400, { error: "Invalid field or issue offset." });
          }
          return send(200, await jiraFieldLocations(instance, project, field, offset));
        }
        if (path === "/api/admin/fields" && request.method === "GET") {
          return send(200, await jiraProjectFields(instance, project));
        }
        if (path === "/api/admin/fields" && request.method === "POST") {
          const input = await smallJson(request);
          if (typeof input?.sourceField !== "string" || !input.sourceField || input.sourceField.length > 200 ||
            typeof input.target !== "string" || input.target.length > 200 ||
            typeof input.newLabel !== "string" || input.newLabel.length > 100) {
            return send(400, { error: "Provide a Jira field and a destination." });
          }
          const saved = await updateProjectFieldMapping(instance, project, input.sourceField, input.target, input.newLabel.trim());
          if (!saved) return send(409, { error: "The destination is invalid or already mapped in this project. Clear the existing mapping first." });
          return send(200, await jiraProjectFields(instance, project));
        }
      }

      if (path === "/api/admin/issue/mapping" && request.method === "POST") {
        const issue = await issueRecord(params.get("id") ?? "");
        if (!issue?.source_instance) return send(404, { error: "Imported Jira issue not found." });
        const input = await smallJson(request);
        if (typeof input?.sourceField !== "string" || input.sourceField.length > 200 ||
          typeof input.target !== "string" || input.target.length > 200 ||
          typeof input.newLabel !== "string" || input.newLabel.length > 100) {
          return send(400, { error: "Provide a Jira field and an existing destination or a name for a new field." });
        }
        const updated = await updateIssueMapping(issue, input.sourceField, input.target, input.newLabel.trim());
        return updated
          ? send(200, await issueFields(issue))
          : send(409, { error: "The destination is invalid or already mapped in this project. Clear the existing mapping first." });
      }

      if (path === "/api/admin/content" && request.method === "GET") {
        const view = params.get("view") ?? "";
        const scope = params.get("scope") ?? "";
        const offset = Number(params.get("offset") ?? "0");
        if (!["spaces", "projects", "pages", "issues"].includes(view) || !Number.isInteger(offset) || offset < 0 || offset > 1_000_000 || scope.length > 128) {
          return send(400, { error: "Invalid content view, offset, or scope." });
        }
        const rows = await browseContent(view, offset, scope);
        return send(200, { rows: rows.slice(0, 100), nextOffset: rows.length > 100 ? offset + 100 : null });
      }
      if (path === "/api/admin/page-tree" && request.method === "GET") {
        const offset = Number(params.get("offset") ?? "0");
        const scope = params.get("scope") ?? "";
        const parent = params.get("parent") ?? "";
        if (!Number.isInteger(offset) || offset < 0 || offset > 1_000_000 || scope.length > 128 || parent.length > 256) {
          return send(400, { error: "Invalid page tree request." });
        }
        return send(200, await browsePageTree(grant?.scope ?? scope, parent, offset));
      }
      if (path === "/api/admin/page-draft") {
        const id = params.get("id") ?? "";
        if (!id || id.length > 256) return send(400, { error: "Invalid page ID." });
        const scope = await pageScope(id);
        if (!scope || (grant && grant.scope !== scope)) return send(404, { error: "Page not found." });
        if (request.method === "GET") {
          const since = params.has("since") ? Number(params.get("since")) : undefined;
          return send(200, await readDraft(id, since));
        }
        if (request.method === "POST") {
          const input = await smallJson(request, 1_040_000);
          if (typeof input?.update !== "string" || (input.epoch !== undefined && typeof input.epoch !== "string")) {
            return send(400, { error: "A valid draft update is required." });
          }
          const result = await writeDraft(id, input);
          return send(result.status, result.body);
        }
      }

      if (path === "/api/admin/page-preview" && request.method === "POST") {
        const payload = await pageInput(request);
        if (!payload) return send(400, { error: "Invalid editor content." });
        const markdown = payload.format === "markdown" ? payload.html : normalizeHtml(payload.html);
        return send(200, { markdown, html: renderMarkdown(markdown) });
      }

      if (path === "/api/admin/page") {
        const id = params.get("id") ?? "";
        if (!id || id.length > 256) return send(400, { error: "Invalid page ID." });
        if (request.method === "GET") {
          const revision = params.has("version") ? Number(params.get("version")) : null;
          if (revision !== null && (!Number.isSafeInteger(revision) || revision < 1 || revision > 2147483647)) {
            return send(400, { error: "Invalid page version." });
          }
          const page = await readPage(id, revision);
          return page && (!grant || page.scope === grant.scope) ? send(200, page) : send(404, { error: "Page or version not found." });
        }
        if (request.method === "POST") {
          const payload = await pageInput(request);
          if (!payload) return send(400, { error: "Provide a title, editor content, and the version being edited. The request must fit within 1 MB." });
          const result = await publishPage(id, payload.version, payload.title, payload.html, payload.format, grant?.scope, payload.draftRevision);
          return send(result.status, result.body);
        }
      }
      if (path === "/api/admin/tooling/normalize" && request.method === "POST") {
        return send(200, await normalizeImported());
      }

      if (path === "/api/admin/tooling" && request.method === "GET") {
        return send(200, {
          confluenceConfigured: Boolean(process.env.CONFLUENCE_BASE_URL && process.env.CONFLUENCE_PAT),
          jiraConfigured: Boolean(process.env.JIRA_BASE_URL && process.env.JIRA_PAT),
        });
      }
      if (path === "/api/admin/tooling/catalog" && request.method === "GET") {
        const source = new URL(request.url ?? "/", "http://localhost").searchParams.get("source");
        if (source !== "confluence" && source !== "jira") return send(400, { error: "Choose Confluence or Jira." });
        try {
          return send(200, await discoverScopes(source));
        } catch (error) {
          return send(502, { error: error instanceof Error ? error.message : "Could not load the source catalog." });
        }
      }
      if (path === "/api/admin/tooling/import") {
        if (request.method === "GET") return send(200, await importStatus(params.get("id") ?? undefined));
        if (request.method === "POST") {
          const job = await startImport(new URL(request.url ?? "/", "http://localhost").searchParams);
          return send(job.status, job.body);
        }
      }
      if (path === "/api/admin/tooling/imported" && request.method === "GET") {
        return send(200, await listImported());
      }
      if (path === "/api/admin/tooling/seed" && request.method === "POST") {
        return send(200, await seedDemo());
      }
    }
    return send(404, { error: "Route not found." });
  } catch (error) {
    console.error("Workspace request failed", error instanceof Error ? error.name : "unknown");
    return send(503, { error: "Workspace operation failed. Check the server and database logs." });
  }
});

if (process.env.WORKSPACE_RUN_MIGRATIONS !== "0") await migrateWorkspace();
await db.query("SELECT id FROM import_jobs LIMIT 0");
const worker = process.env.WORKSPACE_EMBED_WORKER === "0" ? null : startImportWorker();

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    if (draining) return;
    draining = true;
    const timer = setTimeout(() => {
      server.closeAllConnections();
      process.exit(1);
    }, 25_000);
    timer.unref();
    server.close(async () => {
      await worker?.stop();
      await db.end();
      clearTimeout(timer);
    });
  });
}
server.listen(3000, "0.0.0.0");

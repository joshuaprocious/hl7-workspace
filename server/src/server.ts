import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { db } from "./db.ts";
import { seedDemo } from "./tooling/seed.ts";

const adminToken = process.env.ADMIN_TOOLING_TOKEN || "";
const digest = (value: string) => createHash("sha256").update(value).digest();

function adminAuthorized(request: IncomingMessage) {
  const candidate = request.headers.authorization;
  return adminToken.length >= 32 && candidate?.startsWith("Bearer ") &&
    timingSafeEqual(digest(candidate.slice(7)), digest(adminToken));
}

const server = createServer(async (request, response) => {
  const send = (status: number, body: unknown) => {
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    response.end(JSON.stringify(body));
  };
  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  try {
    if (path === "/api/health" && request.method === "GET") {
      const result = await db.query("SELECT EXISTS (SELECT FROM pg_extension WHERE extname = 'vector') AS vector");
      const vector = result.rows[0].vector;
      return send(vector ? 200 : 503, { database: true, vector });
    }
    if (path === "/api/workspace" && request.method === "GET") {
      const [spaces, pages, issues] = await Promise.all([
        db.query("SELECT * FROM spaces ORDER BY name LIMIT 100"),
        db.query("SELECT * FROM pages ORDER BY created_at DESC, slug LIMIT 100"),
        db.query("SELECT * FROM issues ORDER BY created_at DESC, key LIMIT 100"),
      ]);
      return send(200, { spaces: spaces.rows, pages: pages.rows, issues: issues.rows });
    }
    if (path.startsWith("/api/admin/")) {
      if (adminToken.length < 32) return send(503, { error: "Set a tooling token of at least 32 characters." });
      if (!adminAuthorized(request)) return send(401, { error: "A valid tooling token is required." });
      if (path === "/api/admin/tooling" && request.method === "GET") {
        return send(200, {
          confluenceConfigured: Boolean(process.env.CONFLUENCE_BASE_URL && process.env.CONFLUENCE_PAT),
          jiraConfigured: Boolean(process.env.JIRA_BASE_URL && process.env.JIRA_PAT),
        });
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

server.listen(3000, "0.0.0.0");

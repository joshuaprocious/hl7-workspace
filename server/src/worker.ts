import { createServer } from "node:http";
import { db } from "./db.ts";
import { startImportWorker } from "./tooling/import.ts";

await db.query("SELECT id FROM import_jobs LIMIT 0");
const worker = startImportWorker();
let draining = false;
const health = createServer((request, response) => {
  response.writeHead(request.url === "/ready" ? (draining ? 503 : 200) : 404);
  response.end();
});
health.listen(3000, "0.0.0.0");
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    if (draining) return;
    draining = true;
    await worker.stop();
    health.close();
    await db.end();
  });
}

import pg from "pg";

export const db = new pg.Pool({ max: Number(process.env.WORKSPACE_DB_POOL_SIZE || 10), connectionTimeoutMillis: 3000, statement_timeout: 5000 });

db.on("error", (error) => {
  console.error("Idle database connection failed", error.code ?? "unknown");
});

// Migration runner for step 6. Reads migrations/*.sql in filename order and
// applies each unapplied migration inside a transaction against the database
// pointed at by DATABASE_URL.
//
// Runs in plain Node (e.g. `npm run migrate`), not inside the Workers runtime,
// so `fs` and `pg` are both available without restriction.
//
// Idempotent: creates a schema_migrations tracking table, skips already-applied
// versions, and applies each new migration in its own transaction. Safe to run
// repeatedly (locally, in CI, or after a deploy).
import { getPool } from "../src/db";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const MIGRATIONS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "migrations"
);

// Keep rows, SQL, bound values and connection details out of CLI logs.
function safeErrorCode(err: unknown): string {
  if (
    err &&
    typeof err === "object" &&
    "code" in err &&
    typeof (err as { code?: unknown }).code === "string"
  ) {
    return (err as { code: string }).code;
  }
  return err instanceof Error ? err.name : "unknown";
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error("DATABASE_URL is not set. Set it in .dev.vars or your shell.");
    process.exit(1);
  }

  const pool = getPool(databaseUrl);
  try {
    // Tracking table — idempotent create.
    await pool.query(`
      create table if not exists schema_migrations (
        version text primary key,
        applied_at timestamptz not null default now()
      )
    `);

    // Already-applied versions.
    const appliedRes = await pool.query("select version from schema_migrations");
    const applied = new Set(appliedRes.rows.map((r) => r.version as string));

    // Migration files sorted by name. Skip 0001_better_auth_initial.sql —
// that migration is for D1 (auth database) and was applied separately via
// `cf d1 migrations apply`. Neon only gets migrations 0002+.
    const files = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql") && f !== "0001_better_auth_initial.sql")
      .sort();

    for (const file of files) {
      if (applied.has(file)) {
        console.log(`skip: ${file} (already applied)`);
        continue;
      }
      const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query(sql);
        await client.query("insert into schema_migrations (version) values ($1)", [file]);
        await client.query("commit");
        console.log(`apply: ${file}`);
      } catch (err) {
        await client.query("rollback").catch(() => {});
        console.error(`failed: ${file} (${safeErrorCode(err)})`);
        process.exit(1);
      } finally {
        client.release();
      }
    }

    console.log("migrations complete");
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(`migrate failed (${safeErrorCode(err)})`);
  process.exit(1);
});

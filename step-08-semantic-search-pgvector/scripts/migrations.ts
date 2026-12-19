import { Pool } from "pg";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

export const MIGRATIONS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "migrations"
);

// Keep rows, SQL, bound values and connection details out of CLI logs.
export function safeErrorCode(err: unknown): string {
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

// Migration files sorted by name. 0001 is the D1 auth schema and was applied
// via `cf d1 migrations apply`; the tenants migration lives in migrations/d1
// and is also D1-only. Neon gets the numbered business migrations 0002+.
export function listNeonMigrations(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql") && f !== "0001_better_auth_initial.sql")
    .sort();
}

export async function applyMigrations(
  databaseUrl: string,
  options: { label?: string; log?: (line: string) => void } = {}
): Promise<void> {
  const log = options.log ?? console.log;
  const prefix = options.label ? `[${options.label}] ` : "";
  const pool = new Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 10000,
  });
  pool.on("error", () => {
    // Never log the raw driver error: it can contain connection details.
  });

  try {
    await pool.query(`
      create table if not exists schema_migrations (
        version text primary key,
        applied_at timestamptz not null default now()
      )
    `);

    const appliedRes = await pool.query("select version from schema_migrations");
    const applied = new Set(appliedRes.rows.map((r) => r.version as string));

    for (const file of listNeonMigrations()) {
      if (applied.has(file)) {
        log(`${prefix}skip: ${file} (already applied)`);
        continue;
      }
      const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query(sql);
        await client.query(
          "insert into schema_migrations (version) values ($1)",
          [file]
        );
        await client.query("commit");
        log(`${prefix}apply: ${file}`);
      } catch (err) {
        await client.query("rollback").catch(() => {});
        console.error(
          `${prefix}failed: ${file} (${safeErrorCode(err)})`
        );
        throw err;
      } finally {
        client.release();
      }
    }

    log(`${prefix}migrations complete`);
  } finally {
    await pool.end();
  }
}

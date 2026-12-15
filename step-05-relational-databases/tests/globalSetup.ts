// Vitest globalSetup for step 5. Runs in plain Node (not the Workers pool), so
// `fs` is available. Applies all migrations to the test database owned by this
// test run before any test file runs.
//
// DATABASE_URL must point at a Postgres instance this test run owns
// (local Postgres or a temporary Neon branch). It is torn down after the run.
//
// Why globalSetup instead of importing SQL inside the Workers pool:
//   - The Workers-runtime Vitest pool restricts fs access; importing SQL as
//     raw text and executing pg inside miniflare is fragile.
//   - globalSetup runs once in Node, applies migrations via pg, then the test
//     files query the already-migrated database using only pg (no fs).
import { readFileSync, readdirSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { Pool } from "pg";

const MIGRATIONS_DIR = resolve(dirname(__filename), "..", "migrations");

export default async function () {
  // TEST_DATABASE_URL points at a temporary Neon branch (e.g. step-05-test)
  // used ONLY by the test run — it never touches DATABASE_URL (your dev branch).
  const databaseUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error(
      "TEST_DATABASE_URL (or DATABASE_URL) is not set for the test run. Point it at a Postgres instance this test run owns."
    );
  }

  const pool = new Pool({ connectionString: databaseUrl });
  try {
    await pool.query(`
      create table if not exists schema_migrations (
        version text primary key,
        applied_at timestamptz not null default now()
      )
    `);

    const appliedRes = await pool.query("select version from schema_migrations");
    const applied = new Set(
      appliedRes.rows.map((r: { version: string }) => r.version as string)
    );

    const files = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query(sql);
        await client.query("insert into schema_migrations (version) values ($1)", [file]);
        await client.query("commit");
      } catch (err) {
        await client.query("rollback").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    }
  } finally {
    await pool.end();
  }
};

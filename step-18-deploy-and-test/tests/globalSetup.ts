// Vitest globalSetup for step 18. Runs in plain Node (not the Workers pool), so
// `fs` is available. Applies all migrations to the test database owned by this
// test run before any test file runs.
//
// TEST_DATABASE_URL must point at a Postgres instance this test run owns
// (local Postgres or a temporary Neon branch, e.g. step-18-test). The tests
// never fall back to DATABASE_URL, so they can't touch your dev branch or another step.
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
  // TEST_DATABASE_URL points at a temporary Neon branch (e.g. step-18-test)
  // used ONLY by the test run â€” it never touches DATABASE_URL (your dev branch).
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseUrl) {
    // Unit tests must run without the throwaway test Neon branch. The
    // DB-backed test files skip themselves in that case (hasTestDb).
    console.log(
      "globalSetup: TEST_DATABASE_URL not set; skipping Neon migration bootstrap"
    );
    return;
  }

  const pool = new Pool({ connectionString: databaseUrl });
  pool.on("error", () => {});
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

    // 0001 is the D1 auth schema, applied separately with cf d1 migrations apply.
    const files = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql") && f !== "0001_better_auth_initial.sql")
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

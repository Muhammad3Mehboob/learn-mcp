// Migration runner for one Neon database. Reads migrations/*.sql in filename
// order and applies each unapplied migration inside a transaction against the
// database pointed at by DATABASE_URL.
//
// Runs in plain Node (e.g. `npm run migrate`), not inside the Workers runtime,
// so `fs` and `pg` are both available without restriction.
//
// Idempotent: creates a schema_migrations tracking table, skips already-applied
// versions, and applies each new migration in its own transaction. Safe to run
// repeatedly (locally, in CI, or after a deploy). To migrate the shared
// database and every dedicated tenant database together, use:
//
//   npm run migrate:tenants
import { applyMigrations, safeErrorCode } from "./migrations";

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error("DATABASE_URL is not set. Set it in .dev.vars or your shell.");
    process.exit(1);
  }

  await applyMigrations(databaseUrl);
}

main().catch((err) => {
  console.error(`migrate failed (${safeErrorCode(err)})`);
  process.exit(1);
});

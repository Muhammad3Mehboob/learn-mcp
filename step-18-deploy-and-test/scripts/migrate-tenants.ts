// Apply the same numbered migrations to every tenant database in one explicit
// environment: the shared database and the enterprise database.
//
//   npm run migrate:tenants -- --env dev
//   npm run migrate:tenants -- --env staging
//   npm run migrate:tenants -- --env production
//
// Reads owner connection URLs from TENANT_DATABASE_URLS (JSON) or the
// git-ignored .env.<env>.tenants file:
//
//   HYPERDRIVE=postgresql://neondb_owner:...@host/neondb?sslmode=require
//   HYPERDRIVE_ENTERPRISE=postgresql://neondb_owner:...@host/stockroom_enterprise?sslmode=require
//
// Every URL is verified against the environment's direct Neon host pin in
// .env.hosts and its expected database name before any migration runs. It never
// prints a connection string or password.
import {
  assertTenantBindingTarget,
  fail,
  loadValidatedTenantUrls,
  requireOperatorEnvironment,
  safeErrorCode,
} from "./operator-env.mjs";
import { applyMigrations } from "./migrations";

async function main() {
  const { mode, args } = requireOperatorEnvironment(process.argv.slice(2));
  if (args.length > 0) {
    throw fail(`Unexpected argument: ${args[0]}`);
  }

  const urls = loadValidatedTenantUrls(mode, { allowPooler: true });
  const bindings = Object.keys(urls).sort();

  for (const binding of bindings) {
    const target = assertTenantBindingTarget(mode, binding, urls[binding]!, {
      allowPooler: true,
    });
    const directUrl = new URL(target.url.toString());
    directUrl.hostname = target.host;
    await applyMigrations(directUrl.toString(), {
      label: `${mode}:${binding}`,
    });
  }

  console.log(
    `tenant migrations complete for ${mode} (${bindings.join(", ")})`
  );
}

main().catch((err) => {
  console.error(`migrate:tenants failed (${safeErrorCode(err)})`);
  process.exit(1);
});

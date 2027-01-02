// Migration runner for one Neon database in an explicit environment.
//
//   npm run migrate -- --env dev --binding HYPERDRIVE
//   npm run migrate -- --env staging --binding HYPERDRIVE_ENTERPRISE
//
// Reads owner connection URLs from TENANT_DATABASE_URLS (JSON) or the
// git-ignored .env.<env>.tenants file, verifies the target host against the
// environment pin in .env.hosts, and applies each unapplied migrations/*.sql
// file inside its own transaction. It never prints a connection string or
// password.
//
// To migrate both the shared database and the enterprise database together,
// use `npm run migrate:tenants -- --env <env>`.
import {
  fail,
  requireOperatorEnvironment,
  requireTenantBindingUrl,
  safeErrorCode,
} from "./operator-env.mjs";
import { applyMigrations } from "./migrations";

function parseBinding(args: string[]): string {
  let binding = "HYPERDRIVE";
  let seen = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--binding") {
      const next = args[++i];
      if (!next || next.startsWith("--")) {
        throw fail("Missing value for --binding. Expected HYPERDRIVE or HYPERDRIVE_ENTERPRISE.");
      }
      if (seen) throw fail("Pass --binding only once.");
      binding = next;
      seen = true;
    } else if (arg.startsWith("--binding=")) {
      if (seen) throw fail("Pass --binding only once.");
      binding = arg.slice("--binding=".length);
      seen = true;
    } else {
      throw fail(`Unexpected argument: ${arg}`);
    }
  }
  return binding;
}

async function main() {
  const { mode, args } = requireOperatorEnvironment(process.argv.slice(2));
  const binding = parseBinding(args);
  const target = requireTenantBindingUrl(mode, binding, { allowPooler: true });
  // Use Neon's direct host for schema changes even if the owner URL came from
  // the pooled endpoint.
  const directUrl = new URL(target.url.toString());
  directUrl.hostname = target.host;
  await applyMigrations(directUrl.toString(), {
    label: `${mode}:${binding}`,
  });
  console.log(`migrate complete for ${mode} (${binding})`);
}

main().catch((err) => {
  console.error(`migrate failed (${safeErrorCode(err)})`);
  process.exit(1);
});

// Show which tenant database holds each company's business rows.
//
//   npm run check:tenants -- --env dev <org-id> [<org-id> ...]
//   npm run check:tenants -- --env staging
//
// or set STEP18_ENV. Reads owner URLs from the git-ignored .env.<env>.tenants
// file by Hyperdrive binding name and verifies each target host against
// .env.hosts for the selected environment. This is a read-only diagnostic: it
// never prints a connection string, password or other secret. Pass the
// organization IDs you want to check; with no IDs it reports all organizations
// found (up to 20 per database).
import { Pool } from "pg";
import {
  TENANT_BINDINGS,
  assertTenantBindingTarget,
  directNeonUrl,
  fail,
  loadValidatedTenantUrls,
  requireOperatorEnvironment,
  safeErrorCode,
} from "./operator-env.mjs";

const BINDINGS = ["HYPERDRIVE", "HYPERDRIVE_ENTERPRISE"] as const;

async function main() {
  const { mode, args } = requireOperatorEnvironment(process.argv.slice(2));
  const orgIds = args;
  for (const id of orgIds) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) {
      throw fail(
        "org-id may contain only letters, digits, underscores and hyphens."
      );
    }
  }

  const urls = loadValidatedTenantUrls(mode, {
    requireAll: false,
    allowPooler: true,
  });
  if (BINDINGS.every((binding) => !urls[binding])) {
    throw fail(
      `No tenant URLs found for ${mode}. Create git-ignored .env.${mode}.tenants with HYPERDRIVE and HYPERDRIVE_ENTERPRISE owner URLs (see DEPLOYMENT.md).`
    );
  }

  for (const binding of BINDINGS) {
    const raw = urls[binding];
    if (!raw) continue;
    const target = assertTenantBindingTarget(mode, binding, raw, {
      allowPooler: true,
    });
    const database = TENANT_BINDINGS[binding].database;
    const pool = new Pool({
      connectionString: directNeonUrl(target).toString(),
      connectionTimeoutMillis: 5000,
    });
    pool.on("error", () => {});
    try {
      const orders = orgIds.length
        ? await pool.query(
            `select org_id, count(*)::int as orders from orders
             where org_id = any($1::text[]) group by org_id order by org_id`,
            [orgIds]
          )
        : await pool.query(
            `select org_id, count(*)::int as orders from orders
             group by org_id order by org_id limit 20`
          );
      const settings = orgIds.length
        ? await pool.query(
            `select org_id, currency, fiscal_year_start_month, sales_threshold_cents
             from company_settings where org_id = any($1::text[]) order by org_id`,
            [orgIds]
          )
        : await pool.query(
            `select org_id, currency, fiscal_year_start_month, sales_threshold_cents
             from company_settings order by org_id limit 20`
          );
      console.log(`\n${mode} ${binding} (${database}):`);
      console.log("  orders:", JSON.stringify(orders.rows));
      console.log("  settings:", JSON.stringify(settings.rows));
    } catch (err) {
      console.log(
        `\n${mode} ${binding}: query failed (${safeErrorCode(err)})`
      );
    } finally {
      await pool.end();
    }
  }
}

main().catch((err) => {
  console.error(`check:tenants failed (${safeErrorCode(err)})`);
  process.exit(1);
});

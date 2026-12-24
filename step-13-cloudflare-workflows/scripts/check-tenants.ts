// Show which tenant database holds each company's business rows.
//
//   npm run check:tenants -- <org-id> [<org-id> ...]
//
// Reads owner URLs from the git-ignored .env.tenants file by Hyperdrive binding
// name. This is a read-only diagnostic: it never prints a connection string,
// password or other secret. Pass the organization IDs you want to check; with
// no arguments it reports all organizations found (up to 20 per database).
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { safeErrorCode } from "./migrations";

const TENANT_ENV_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".env.tenants"
);
const BINDINGS = ["HYPERDRIVE", "HYPERDRIVE_ENTERPRISE"] as const;

function loadUrls(): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(TENANT_ENV_PATH)) return out;
  for (const line of readFileSync(TENANT_ENV_PATH, "utf8")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (key && value) out[key] = value;
  }
  return out;
}

async function main() {
  const orgIds = process.argv.slice(2).filter((id) => /^[A-Za-z0-9_-]+$/.test(id));
  const urls = loadUrls();
  if (BINDINGS.every((binding) => !urls[binding])) {
    console.error(
      "No tenant URLs found. Create .env.tenants with HYPERDRIVE and HYPERDRIVE_ENTERPRISE owner URLs."
    );
    process.exit(1);
  }

  for (const binding of BINDINGS) {
    const url = urls[binding];
    if (!url) continue;
    const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 5000 });
    pool.on("error", () => {});
    try {
      const database = new URL(url).pathname.slice(1) || "(default)";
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
      console.log(`\n${binding} (${database}):`);
      console.log("  orders:", JSON.stringify(orders.rows));
      console.log("  settings:", JSON.stringify(settings.rows));
    } catch (err) {
      console.log(`\n${binding}: query failed (${safeErrorCode(err)})`);
    } finally {
      await pool.end();
    }
  }
}

main().catch((err) => {
  console.error(`check:tenants failed (${safeErrorCode(err)})`);
  process.exit(1);
});

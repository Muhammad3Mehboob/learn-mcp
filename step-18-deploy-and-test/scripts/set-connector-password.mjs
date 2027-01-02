// Sets the connector role password on one deployed environment's Neon branch
// and saves the two direct connector URLs to a git-ignored file for the owner
// to use when creating that environment's Hyperdrive configs.
//
// Run from your own terminal, in step-18-deploy-and-test:
//
//   node scripts/set-connector-password.mjs --env staging
//   node scripts/set-connector-password.mjs --env production
//
// Reads the owner URLs for HYPERDRIVE and HYPERDRIVE_ENTERPRISE from
// .env.<env>.tenants and verifies both hosts against .env.hosts. It writes
// HYPERDRIVE_CONNECTOR_URL and HYPERDRIVE_ENTERPRISE_CONNECTOR_URL to
// .env.<env>.connector. It never prints the password or any URL.
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import pg from "pg";
import {
  STEP_DIR,
  TENANT_BINDINGS,
  fail,
  loadValidatedTenantUrls,
  requireOperatorEnvironment,
  safeErrorCode,
  upsertEnvFileValue,
} from "./operator-env.mjs";

const { mode } = requireOperatorEnvironment(process.argv.slice(2));
if (mode !== "staging" && mode !== "production") {
  console.error(
    "Refusing: set-connector-password.mjs is for deployed environments only. Pass --env staging or --env production."
  );
  process.exit(1);
}

try {
  const urls = loadValidatedTenantUrls(mode, { allowPooler: true });
  const sharedTarget = new URL(urls.HYPERDRIVE);
  const host = sharedTarget.hostname.replace(/-pooler\./g, ".");
  sharedTarget.hostname = host;

  const password = randomBytes(32).toString("base64url");
  if (!/^[A-Za-z0-9_-]+$/.test(password)) {
    fail("generated password failed validation");
  }

  const owner = new pg.Client({ connectionString: sharedTarget.toString() });
  owner.on("error", () => {});
  await owner.connect();
  try {
    const roleRes = await owner.query(
      `select rolname, rolcanlogin, rolbypassrls, rolsuper, rolcreatedb,
              rolcreaterole, rolreplication, rolinherit
         from pg_roles
        where rolname = 'learn_mcp_connector'`
    );
    const role = roleRes.rows[0];
    if (!role) {
      fail(
        `learn_mcp_connector role is missing in ${mode}; apply the ${mode} migrations first`
      );
    }
    if (
      role.rolcanlogin !== true ||
      role.rolbypassrls !== false ||
      role.rolsuper !== false ||
      role.rolcreatedb !== false ||
      role.rolcreaterole !== false ||
      role.rolreplication !== false ||
      role.rolinherit !== false
    ) {
      fail("learn_mcp_connector has unexpected role attributes");
    }

    const inheritedRes = await owner.query(
      `select count(*)::int as n
         from pg_auth_members m
         join pg_roles member_role on member_role.oid = m.member
         join pg_roles granted_role on granted_role.oid = m.roleid
        where member_role.rolname = 'learn_mcp_connector'
          and granted_role.rolbypassrls`
    );
    if (inheritedRes.rows[0]?.n !== 0) {
      fail("learn_mcp_connector inherits BYPASSRLS");
    }

    // Password is URL-safe base64url: no quote or backslash characters.
    await owner.query(`alter role learn_mcp_connector password '${password}'`);
  } finally {
    await owner.end().catch(() => {});
  }

  const connectorUrls = {};
  for (const [binding, spec] of Object.entries(TENANT_BINDINGS)) {
    const connectorUrl = new URL(sharedTarget.toString());
    connectorUrl.hostname = host;
    connectorUrl.username = "learn_mcp_connector";
    connectorUrl.password = password;
    connectorUrl.pathname = `/${spec.database}`;
    connectorUrl.search = "sslmode=require";
    connectorUrls[binding] = connectorUrl.toString();
  }

  const connectorEnvPath = resolve(STEP_DIR, `.env.${mode}.connector`);
  upsertEnvFileValue(
    connectorEnvPath,
    "HYPERDRIVE_CONNECTOR_URL",
    connectorUrls.HYPERDRIVE
  );
  upsertEnvFileValue(
    connectorEnvPath,
    "HYPERDRIVE_ENTERPRISE_CONNECTOR_URL",
    connectorUrls.HYPERDRIVE_ENTERPRISE
  );

  for (const [binding, connectionString] of Object.entries(connectorUrls)) {
    const check = new pg.Client({ connectionString });
    check.on("error", () => {});
    await check.connect();
    try {
      const res = await check.query(
        "select current_user as role, rolbypassrls from pg_roles where rolname = current_user"
      );
      if (
        res.rows[0]?.role !== "learn_mcp_connector" ||
        res.rows[0]?.rolbypassrls !== false
      ) {
        fail(`connector verification failed for ${binding}`);
      }
    } finally {
      await check.end().catch(() => {});
    }
  }

  console.log(
    `OK: connector password set on ${mode}, connector URLs saved to git-ignored .env.${mode}.connector (direct host), both connections verified with rolbypassrls=false.`
  );
} catch (e) {
  console.error("Failed: " + safeErrorCode(e));
  process.exit(1);
}

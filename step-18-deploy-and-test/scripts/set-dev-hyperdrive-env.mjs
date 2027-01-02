// Prepare the local-only dev environment:
//   - verify the dev owner URL and .dev.vars connector URL belong to the dev
//     branch host pinned in .env.hosts (and not another environment)
//   - refresh the connector role password on the dev branch from the password
//     already in the git-ignored .dev.vars CONNECTOR_DATABASE_URL
//   - write the two local Hyperdrive connection strings into git-ignored .env
//
// Run from your own terminal, in step-18-deploy-and-test:
//
//   node scripts/set-dev-hyperdrive-env.mjs --env dev
//
// It never prints a password, token or connection string. Apply the dev
// migrations first (`npm run migrate:tenants -- --env dev`) so the connector
// role and database policies exist.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  STEP_DIR,
  assertNeonTarget,
  envFilePath,
  fail,
  parseEnvFile,
  readTenantUrls,
  requireOperatorEnvironment,
  requireTenantBindingUrl,
  safeErrorCode,
  upsertEnvFileValue,
} from "./operator-env.mjs";

function reportError(err) {
  return safeErrorCode(err);
}

const { mode } = requireOperatorEnvironment(process.argv.slice(2));
if (mode !== "dev") {
  console.error("Refusing: this script prepares the local dev environment only. Pass --env dev.");
  process.exit(1);
}

try {
  const devVarsPath = envFilePath("dev");
  if (!existsSync(devVarsPath)) fail("missing .dev.vars");
  const devVars = parseEnvFile(devVarsPath);
  if (!devVars.CONNECTOR_DATABASE_URL) {
    fail(
      "CONNECTOR_DATABASE_URL missing from .dev.vars. Add the dev branch's learn_mcp_connector direct URL to .dev.vars (see .dev.vars.example)."
    );
  }

  const tenantUrls = readTenantUrls("dev");
  let ownerTarget;
  if (tenantUrls.HYPERDRIVE) {
    ownerTarget = requireTenantBindingUrl("dev", "HYPERDRIVE", {
      allowPooler: true,
    });
  } else if (devVars.DATABASE_URL) {
    // Backwards-compatible shortcut for local dev: the shared owner URL may
    // live in .dev.vars instead of .env.dev.tenants. It is still checked
    // against the dev host pin below.
    ownerTarget = assertNeonTarget(devVars.DATABASE_URL, {
      mode: "dev",
      label: "DATABASE_URL in .dev.vars",
      role: "neondb_owner",
      database: "neondb",
      allowPooler: true,
    });
  } else {
    fail(
      "No dev shared owner URL. Create git-ignored .env.dev.tenants with HYPERDRIVE and HYPERDRIVE_ENTERPRISE owner URLs (see .env.example)."
    );
  }

  const connectorTarget = assertNeonTarget(devVars.CONNECTOR_DATABASE_URL, {
    mode: "dev",
    label: "CONNECTOR_DATABASE_URL in .dev.vars",
    role: "learn_mcp_connector",
    database: "neondb",
    allowPooler: true,
  });
  if (ownerTarget.host !== connectorTarget.host) {
    fail("DATABASE_URL and CONNECTOR_DATABASE_URL in .dev.vars must point at the same dev branch host");
  }
  if (!connectorTarget.url.password) {
    fail("CONNECTOR_DATABASE_URL has no password");
  }

  // Build both local connector direct URLs for the dev branch: shared (neondb)
  // and enterprise (stockroom_enterprise) databases on the same dev branch.
  const devConnector = new URL(ownerTarget.url.toString());
  devConnector.username = "learn_mcp_connector";
  devConnector.password = connectorTarget.url.password;
  devConnector.hostname = ownerTarget.host;
  devConnector.pathname = "/neondb";
  devConnector.search = "sslmode=require";
  const devConnectorEnterprise = new URL(devConnector.toString());
  devConnectorEnterprise.pathname = "/stockroom_enterprise";

  const { Client } = await import("pg");

  function escapeLiteral(value) {
    // Safe SQL string literal: standard_conforming_strings is on by default.
    return "'" + String(value).replaceAll("'", "''") + "'";
  }

  async function withClient(connectionString, fn) {
    const client = new Client({ connectionString, connectionTimeoutMillis: 10000 });
    client.on("error", () => {
      /* avoid unhandled error */
    });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end().catch(() => {});
    }
  }

  const ownerDirect = new URL(ownerTarget.url.toString());
  ownerDirect.hostname = ownerTarget.host;

  await withClient(ownerDirect.toString(), async (client) => {
    const roleRes = await client.query(
      `select rolcanlogin, rolbypassrls, rolsuper, rolcreatedb,
              rolcreaterole, rolreplication, rolinherit
         from pg_roles
        where rolname = 'learn_mcp_connector'`
    );
    const role = roleRes.rows[0];
    if (!role) {
      fail("learn_mcp_connector role is missing; apply dev migrations (npm run migrate:tenants -- --env dev) first");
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

    // Refresh the role password to the value in .dev.vars. Password cannot be
    // a bind parameter in ALTER ROLE; use a safely escaped literal. Never print.
    const pw = escapeLiteral(connectorTarget.url.password);
    await client.query(`alter role learn_mcp_connector password ${pw}`);
  });

  // Verify both local databases accept the connector role without BYPASSRLS.
  for (const [label, url] of [
    ["shared", devConnector.toString()],
    ["enterprise", devConnectorEnterprise.toString()],
  ]) {
    const row = await withClient(url, async (client) => {
      const res = await client.query(
        "select rolname, rolbypassrls from pg_roles where rolname = current_user"
      );
      return res.rows[0];
    });
    if (!row) fail(`current_user role not found on dev ${label}`);
    if (row.rolname !== "learn_mcp_connector") {
      fail(`connected as unexpected role on dev ${label}`);
    }
    if (row.rolbypassrls !== false) {
      fail(`learn_mcp_connector has rolbypassrls=true on dev ${label}`);
    }
  }

  // Write both local Hyperdrive connection strings. The deployed Worker never
  // reads these; it reaches Neon only through its environment's Hyperdrive.
  const envPath = resolve(STEP_DIR, ".env");
  upsertEnvFileValue(
    envPath,
    "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE",
    devConnector.toString()
  );
  upsertEnvFileValue(
    envPath,
    "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE",
    devConnectorEnterprise.toString()
  );

  console.log("ok: connector role validated on dev shared and enterprise databases (no secret printed)");
  console.log("ok: .env updated for dev shared and enterprise connector direct URLs");
} catch (err) {
  console.error("verification failed: " + reportError(err));
  process.exit(1);
}

// Sets the connector role password on the step-18 test branch and saves
// TEST_CONNECTOR_DATABASE_URL in the git-ignored .dev.vars.test file, using
// Neon's direct host. Run from your own terminal, in step-18-deploy-and-test:
//
//   node scripts/set-test-password.mjs --env test
//
// Never prints the password or URL. Requires TEST_DATABASE_URL (owner) in
// .dev.vars.test, a test host pinned in .env.hosts, and the connector role
// created by migration 0006 applied to the test branch.
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import pg from "pg";
import {
  assertNeonTarget,
  envFilePath,
  fail,
  parseEnvFile,
  requireOperatorEnvironment,
  safeErrorCode,
  upsertEnvFileValue,
} from "./operator-env.mjs";

const { mode } = requireOperatorEnvironment(process.argv.slice(2));
if (mode !== "test") {
  console.error("Refusing: this script prepares the test branch only. Pass --env test.");
  process.exit(1);
}

try {
  const envPath = envFilePath("test");
  if (!existsSync(envPath)) fail("missing .dev.vars.test");
  const env = parseEnvFile(envPath);
  if (!env.TEST_DATABASE_URL) fail("missing TEST_DATABASE_URL in .dev.vars.test");

  const ownerTarget = assertNeonTarget(env.TEST_DATABASE_URL, {
    mode: "test",
    label: "TEST_DATABASE_URL in .dev.vars.test",
    role: "neondb_owner",
    database: "neondb",
    allowPooler: true,
  });

  const password = randomBytes(32).toString("base64url");
  if (!/^[A-Za-z0-9_-]+$/.test(password)) {
    fail("generated password failed validation");
  }

  const ownerUrl = new URL(ownerTarget.url.toString());
  ownerUrl.hostname = ownerTarget.host;
  const owner = new pg.Client({ connectionString: ownerUrl.toString() });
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
      fail("learn_mcp_connector role is missing; apply test migrations first");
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
    // Password is URL-safe base64url: no quote or backslash characters.
    await owner.query(`alter role learn_mcp_connector password '${password}'`);
  } finally {
    await owner.end().catch(() => {});
  }

  // Use Neon's direct (non-pooler) host for the connector URL.
  const connectorUrl = new URL(ownerTarget.url.toString());
  connectorUrl.hostname = ownerTarget.host;
  connectorUrl.username = "learn_mcp_connector";
  connectorUrl.password = password;
  connectorUrl.pathname = "/neondb";
  connectorUrl.search = "sslmode=require";

  upsertEnvFileValue(
    envPath,
    "TEST_CONNECTOR_DATABASE_URL",
    connectorUrl.toString()
  );

  const check = new pg.Client({ connectionString: connectorUrl.toString() });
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
      fail("connector verification failed");
    }
  } finally {
    await check.end().catch(() => {});
  }

  console.log(
    "OK: password set, TEST_CONNECTOR_DATABASE_URL saved (direct host), connector verified with rolbypassrls=false."
  );
} catch (e) {
  console.error("Failed: " + safeErrorCode(e));
  process.exit(1);
}

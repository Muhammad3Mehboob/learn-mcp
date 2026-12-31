// Sets the connector role password on the step-17 production branch and saves
// CONNECTOR_DATABASE_URL in .dev.vars, using Neon's direct host.
// Run from your own terminal, in step-17-testing-and-observability:
//
//   node scripts/set-connector-password.mjs
//
// Reads the owner connection from DATABASE_URL in .env.production (the step-17
// production branch) and the connector role created by migration 0006. Saves
// CONNECTOR_DATABASE_URL in .dev.vars using Neon's direct host. Never prints
// the password or any URL.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";

const envPath = fileURLToPath(new URL("../.dev.vars", import.meta.url));
const prodEnvPath = fileURLToPath(new URL("../.env.production", import.meta.url));
const testEnvPath = fileURLToPath(new URL("../.dev.vars.test", import.meta.url));

function fail(message) {
  const err = new Error(message);
  err.safe = true;
  throw err;
}

function readEnv(file) {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  const values = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    values[line.slice(0, eq).trim()] = line
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
  }
  return values;
}

try {
  const envText = existsSync(envPath)
    ? readFileSync(envPath, "utf8").replace(/^\uFEFF/, "")
    : "";
  if (!envText) fail("missing .dev.vars");

  const prodEnv = readEnv(prodEnvPath);
  if (!prodEnv.DATABASE_URL) fail("missing DATABASE_URL in .env.production");

  const url = new URL(prodEnv.DATABASE_URL);
  if (!/^postgres(ql)?:$/.test(url.protocol)) fail("bad DATABASE_URL protocol");
  if (url.username !== "neondb_owner") {
    fail("DATABASE_URL in .env.production must be the neondb_owner connection");
  }
  if (!url.password) fail("DATABASE_URL has no password");

  // Refuse to touch the dev or test branch even if the wrong URL is supplied.
  const devEnv = readEnv(envPath);
  const testEnv = readEnv(testEnvPath);
  const directHost = url.hostname.replace(/-pooler\./g, ".");
  if (directHost.includes("-pooler")) fail("could not derive direct host");
  const forbidden = [
    ...(devEnv.DATABASE_URL ? [devEnv.DATABASE_URL] : []),
    ...(testEnv.TEST_DATABASE_URL ? [testEnv.TEST_DATABASE_URL] : []),
    ...(testEnv.TEST_CONNECTOR_DATABASE_URL ? [testEnv.TEST_CONNECTOR_DATABASE_URL] : []),
  ];
  for (const value of forbidden) {
    const otherHost = new URL(value).hostname.replace(/-pooler\./g, ".");
    if (directHost === otherHost) {
      fail("refusing: production URL points at the dev or test branch");
    }
  }

  const password = randomBytes(32).toString("base64url");
  if (!/^[A-Za-z0-9_-]+$/.test(password)) fail("generated password failed validation");

  const owner = new pg.Client({ connectionString: prodEnv.DATABASE_URL });
  await owner.connect();
  try {
    const roleRes = await owner.query(
      `select rolname, rolcanlogin, rolbypassrls, rolsuper, rolcreatedb,
              rolcreaterole, rolreplication, rolinherit
         from pg_roles
        where rolname = 'learn_mcp_connector'`
    );
    const role = roleRes.rows[0];
    if (!role) fail("learn_mcp_connector role is missing; apply migration 0006 first");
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

  // Use Neon's direct (non-pooler) host for the connector URL.
  url.hostname = directHost;
  url.username = "learn_mcp_connector";
  url.password = password;
  const connectorUrl = url.toString();

  const eol = envText.includes("\r\n") ? "\r\n" : "\n";
  const kept = envText
    .split(/\r?\n/)
    .filter((l) => !l.trim().startsWith("CONNECTOR_DATABASE_URL="));
  while (kept.length && kept[kept.length - 1] === "") kept.pop();
  kept.push("CONNECTOR_DATABASE_URL=" + connectorUrl);
  writeFileSync(envPath, kept.join(eol) + eol, "utf8");

  const check = new pg.Client({ connectionString: connectorUrl });
  await check.connect();
  try {
    const res = await check.query(
      "select current_user as role, rolbypassrls from pg_roles where rolname = current_user"
    );
    if (res.rows[0]?.role !== "learn_mcp_connector" || res.rows[0]?.rolbypassrls !== false) {
      fail("connector verification failed");
    }
  } finally {
    await check.end().catch(() => {});
  }

  console.log(
    "OK: password set on step-17 production, CONNECTOR_DATABASE_URL saved (direct host), connector verified with rolbypassrls=false."
  );
} catch (e) {
  if (e && e.safe === true) {
    console.error("Failed: " + e.message);
  } else {
    console.error(
      "Failed with code: " + (e && (e.code || e.name) ? e.code || e.name : "unknown")
    );
  }
  process.exit(1);
}

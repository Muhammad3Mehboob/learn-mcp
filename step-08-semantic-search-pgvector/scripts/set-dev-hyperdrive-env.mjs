import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

function loadEnv(path) {
  const out = {};
  if (!existsSync(path)) return out;
  for (const raw of readFileSync(path, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

function safeError(err) {
  if (err && typeof err === "object" && "code" in err && typeof err.code === "string") return err.code;
  return err instanceof Error ? err.name : "unknown";
}

const devVars = loadEnv(".dev.vars");
const ownerDev = devVars.DATABASE_URL;
const connectorProd = devVars.CONNECTOR_DATABASE_URL;
if (!ownerDev) throw new Error("DATABASE_URL missing from .dev.vars");
if (!connectorProd) throw new Error("CONNECTOR_DATABASE_URL missing from .dev.vars");

const ownerUrl = new URL(ownerDev);
const connectorUrl = new URL(connectorProd);

if (ownerUrl.username !== "neondb_owner") throw new Error("DATABASE_URL is not the neondb_owner URL");
if (connectorUrl.username !== "learn_mcp_connector") throw new Error("CONNECTOR_DATABASE_URL is not the learn_mcp_connector URL");
if (!connectorUrl.password) throw new Error("CONNECTOR_DATABASE_URL has no password");

// The dev branch must not be the production branch and must not be the test branch.
const devHost = ownerUrl.hostname.replace(/-pooler\./g, ".");
const prodHost = connectorUrl.hostname.replace(/-pooler\./g, ".");
if (devHost === prodHost) throw new Error("Refusing: dev DATABASE_URL host matches the production connector host");

const testVars = loadEnv(".dev.vars.test");
for (const k of ["TEST_DATABASE_URL", "TEST_CONNECTOR_DATABASE_URL"]) {
  const v = testVars[k];
  if (v) {
    const h = new URL(v).hostname.replace(/-pooler\./g, ".");
    if (devHost === h) throw new Error("Refusing: dev host matches a step-08-test host");
  }
}

// Build the connector direct URL for the dev branch. Password comes from the
// connector role (same role/password across child branches), never printed.
const devConnector = new URL(ownerDev);
devConnector.username = "learn_mcp_connector";
devConnector.password = connectorUrl.password;
devConnector.hostname = devHost;
devConnector.pathname = "/neondb";
devConnector.search = "sslmode=require";

const envPath = ".env";
const key = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";
const line = `${key}=${devConnector.toString()}`;
let content = "";
if (existsSync(envPath)) content = readFileSync(envPath, "utf8");
const re = new RegExp(`^${key}=.*$`, "m");
if (re.test(content)) {
  content = content.replace(re, line);
} else {
  const prefix = content.length === 0 ? "" : content.replace(/\s*$/, "\n");
  content = prefix + line + "\n";
}
writeFileSync(envPath, content, "utf8");

// Ensure the connector password is set on step-08-dev (child branch may not
// carry the parent's role/password). Uses the dev owner URL only. Never prints.
const { Client } = await import("pg");

function escapeLiteral(value) {
  // Safe SQL string literal: standard_conforming_strings is on by default.
  return "'" + String(value).replaceAll("'", "''") + "'";
}

async function withClient(connectionString, fn) {
  const client = new Client({ connectionString, connectionTimeoutMillis: 10000 });
  client.on("error", () => { /* avoid unhandled error */ });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

const ownerDirect = new URL(ownerDev);
ownerDirect.hostname = devHost;

try {
  await withClient(ownerDirect.toString(), async (client) => {
    // Apply missing RLS/least-privilege migrations on dev only (idempotent).
    await client.query(`
      create table if not exists schema_migrations (
        version text primary key,
        applied_at timestamptz not null default now()
      )
    `);
    const applied = new Set(
      (await client.query("select version from schema_migrations")).rows.map((r) => r.version)
    );
    const migrationsDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "migrations");
    for (const version of ["0006_least_privilege_role.sql", "0007_row_level_security.sql"]) {
      if (applied.has(version)) continue;
      const sql = readFileSync(resolve(migrationsDir, version), "utf8");
      await client.query("begin");
      try {
        await client.query(sql);
        await client.query("insert into schema_migrations (version) values ($1)", [version]);
        await client.query("commit");
        console.log("ok: applied " + version + " to step-08-dev");
      } catch (e) {
        await client.query("rollback").catch(() => {});
        throw e;
      }
    }

    // Set/refresh connector password on dev. Password cannot be a bind parameter
    // in ALTER ROLE; use a safely escaped literal. Never print the password.
    const pw = escapeLiteral(connectorUrl.password);
    await client.query(`ALTER ROLE learn_mcp_connector WITH LOGIN PASSWORD ${pw}`);
  });
  console.log("ok: connector password set on step-08-dev (owner connection, no secret printed)");

  // Verify the connector role on the dev branch.
  const row = await withClient(devConnector.toString(), async (client) => {
    const res = await client.query(
      "select rolname, rolbypassrls from pg_roles where rolname = current_user"
    );
    return res.rows[0];
  });
  if (!row) throw new Error("current_user role not found");
  if (row.rolname !== "learn_mcp_connector") throw new Error("connected as unexpected role");
  if (row.rolbypassrls !== false) throw new Error("learn_mcp_connector has rolbypassrls=true");
  console.log("ok: .env updated for step-08-dev connector direct URL");
  console.log("ok: connected role=" + row.rolname + " rolbypassrls=" + row.rolbypassrls);
} catch (err) {
  console.error("verification failed: " + safeError(err));
  process.exit(1);
}

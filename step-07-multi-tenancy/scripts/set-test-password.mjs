// Sets the connector role password on the step-07-test branch and saves
// TEST_CONNECTOR_DATABASE_URL in .dev.vars.test, using Neon's direct host.
// Run from your own terminal:
//
//   node scripts/set-test-password.mjs
//
// Never prints the password or URL. Requires TEST_DATABASE_URL (owner) in
// .dev.vars.test, and the connector role created by migration 0006.
import { readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";

const envPath = fileURLToPath(new URL("../.dev.vars.test", import.meta.url));

try {
  const text = readFileSync(envPath, "utf8").replace(/^\uFEFF/, "");
  const ownerLine = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith("TEST_DATABASE_URL="));
  if (!ownerLine) throw new Error("missing TEST_DATABASE_URL");

  const ownerText = ownerLine.slice(ownerLine.indexOf("=") + 1).trim().replace(/^['"]|['"]$/g, "");
  const url = new URL(ownerText);
  if (!/^postgres(ql)?:$/.test(url.protocol)) throw new Error("bad protocol");
  if (!url.username || url.username === "learn_mcp_connector") throw new Error("TEST_DATABASE_URL must be the owner URL");

  // Use Neon's direct (non-pooler) host for the connector URL.
  url.hostname = url.hostname.replace(/-pooler\./g, ".");
  if (url.hostname.includes("-pooler")) throw new Error("could not derive direct host");

  const password = randomBytes(32).toString("base64url");
  const owner = new pg.Client({ connectionString: url.toString() });
  await owner.connect();
  try {
    // Password is URL-safe base64url: no quote or backslash characters.
    await owner.query(`alter role learn_mcp_connector password '${password}'`);
  } finally {
    await owner.end().catch(() => {});
  }

  url.username = "learn_mcp_connector";
  url.password = password;
  const connectorUrl = url.toString();

  const kept = text.split(/\r?\n/).filter((l) => !l.trim().startsWith("TEST_CONNECTOR_DATABASE_URL="));
  while (kept.length && kept[kept.length - 1] === "") kept.pop();
  kept.push("TEST_CONNECTOR_DATABASE_URL=" + connectorUrl);
  writeFileSync(envPath, kept.join("\r\n") + "\r\n", "utf8");

  const check = new pg.Client({ connectionString: connectorUrl });
  await check.connect();
  try {
    const res = await check.query("select current_user as role, rolbypassrls from pg_roles where rolname = current_user");
    if (res.rows[0]?.role !== "learn_mcp_connector" || res.rows[0]?.rolbypassrls !== false) {
      throw new Error("connector verification failed");
    }
  } finally {
    await check.end().catch(() => {});
  }

  console.log("OK: password set, TEST_CONNECTOR_DATABASE_URL saved (direct host), connector verified with rolbypassrls=false.");
} catch (e) {
  console.error("Failed with code: " + (e && (e.code || e.name) ? (e.code || e.name) : "unknown"));
  process.exit(1);
}

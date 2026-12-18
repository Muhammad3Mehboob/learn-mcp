// Apply the same numbered migrations to every tenant database: the shared
// database and each dedicated enterprise database.
//
// Runs in plain Node (e.g. `npm run migrate:tenants`). Reads a git-ignored
// `.env.tenants` file mapping each tenant's database_binding name (the value
// stored in D1's tenants.database_binding column) to an OWNER connection URL:
//
//   HYPERDRIVE=postgresql://neondb_owner:...@host/neondb?sslmode=require
//   HYPERDRIVE_ENTERPRISE=postgresql://neondb_owner:...@host/stockroom_enterprise?sslmode=require
//
// Alternatively set TENANT_DATABASE_URLS to a JSON object with the same
// binding -> owner URL mapping. Owner URLs are needed only by this CLI script
// (to run schema migrations); the deployed Worker reaches Neon as
// learn_mcp_connector through each tenant's Hyperdrive config.
//
// Keep every binding used in D1's tenants table represented here so a new
// migration reaches shared and dedicated databases together.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyMigrations, safeErrorCode } from "./migrations";

const TENANT_ENV_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  ".env.tenants"
);
const BINDING_PATTERN = /^HYPERDRIVE(?:_[A-Z0-9_]+)?$/;

function parseEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(path)) return out;
  for (const rawLine of readFileSync(path, "utf8")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const value = line
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    if (key && value) out[key] = value;
  }
  return out;
}

function loadTenantDatabaseUrls(): Record<string, string> {
  const raw = process.env.TENANT_DATABASE_URLS;
  if (raw) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("TENANT_DATABASE_URLS must be a JSON object of binding -> URL");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("TENANT_DATABASE_URLS must be a JSON object of binding -> URL");
    }
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0
      )
    );
  }

  const fromFile = parseEnvFile(TENANT_ENV_PATH);
  if (Object.keys(fromFile).length > 0) return fromFile;

  if (process.env.DATABASE_URL) {
    return { HYPERDRIVE: process.env.DATABASE_URL };
  }
  return {};
}

async function main() {
  const urls = loadTenantDatabaseUrls();
  const bindings = Object.keys(urls)
    .filter((binding) => BINDING_PATTERN.test(binding))
    .sort();

  if (bindings.length === 0) {
    console.error(
      "No tenant database URLs found. Set TENANT_DATABASE_URLS or create .env.tenants with HYPERDRIVE=<owner URL> and one entry per dedicated binding."
    );
    process.exit(1);
  }
  for (const key of Object.keys(urls)) {
    if (!BINDING_PATTERN.test(key)) {
      console.error(`Refusing unknown database binding name: ${key}`);
      process.exit(1);
    }
  }

  for (const binding of bindings) {
    const url = urls[binding]!;
    let protocol: string;
    try {
      protocol = new URL(url).protocol;
    } catch {
      console.error(`Invalid database URL for binding ${binding}`);
      process.exit(1);
    }
    if (protocol !== "postgres:" && protocol !== "postgresql:") {
      console.error(`Invalid database URL protocol for binding ${binding}`);
      process.exit(1);
    }
    await applyMigrations(url, { label: binding });
  }

  console.log(`tenant migrations complete (${bindings.join(", ")})`);
}

main().catch((err) => {
  console.error(`migrate:tenants failed (${safeErrorCode(err)})`);
  process.exit(1);
});

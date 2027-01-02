// Shared safety helpers for the step 18 operator scripts.
//
// Every script that connects to Neon must be given an explicit environment
// (`--env dev|staging|production|test`, or STEP18_ENV). The selected
// environment's direct Neon host must match the host pinned for that
// environment in the git-ignored `.env.hosts` file:
//
//   DEV_NEON_HOST=ep-...us-east-2.aws.neon.tech
//   STAGING_NEON_HOST=ep-...us-east-2.aws.neon.tech
//   PRODUCTION_NEON_HOST=ep-...us-east-2.aws.neon.tech
//   TEST_NEON_HOST=ep-...us-east-2.aws.neon.tech
//
// The pins are hostnames only (never passwords), keep staging and production
// visibly separate, and make a copy-pasted connection string fail closed. None
// of these helpers ever prints a connection string or password.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const STEP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEPLOYMENT_MODES = ["dev", "staging", "production", "test"];
export const TENANT_BINDINGS = {
  HYPERDRIVE: { database: "neondb" },
  HYPERDRIVE_ENTERPRISE: { database: "stockroom_enterprise" },
};
const BINDING_PATTERN = /^HYPERDRIVE(?:_[A-Z0-9_]+)?$/;
const HOSTS_PATH = resolve(STEP_DIR, ".env.hosts");

export function fail(message) {
  const err = new Error(message);
  err.safe = true;
  return err;
}

export function parseEnvFile(path) {
  const out = {};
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

export function requireOperatorEnvironment(argv, options = {}) {
  const { defaultMode } = options;
  let chosen;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--env") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) {
        throw fail(
          `Missing value for --env. Expected one of: ${DEPLOYMENT_MODES.join(", ")}.`
        );
      }
      if (chosen !== undefined) throw fail("Pass --env only once.");
      chosen = next;
    } else if (arg.startsWith("--env=")) {
      if (chosen !== undefined) throw fail("Pass --env only once.");
      chosen = arg.slice("--env=".length);
    } else {
      rest.push(arg);
    }
  }
  const mode = chosen ?? process.env.STEP18_ENV ?? defaultMode;
  if (!mode) {
    throw fail(
      `Explicit environment required. Pass --env <${DEPLOYMENT_MODES.join("|")}> or set STEP18_ENV.`
    );
  }
  if (!DEPLOYMENT_MODES.includes(mode)) {
    throw fail(
      `Unknown environment "${mode}". Expected one of: ${DEPLOYMENT_MODES.join(", ")}.`
    );
  }
  return { mode, args: rest };
}

function rejectPlaceholder(value, label) {
  if (
    !value ||
    /REPLACE_WITH|your-|placeholder|example/i.test(value)
  ) {
    throw fail(`${label} still contains a placeholder value.`);
  }
}

function normalizeDirectHost(hostname, label) {
  const host = String(hostname).trim().toLowerCase();
  if (!host || !host.endsWith(".neon.tech") || host === "neon.tech") {
    throw fail(`${label} must use a Neon hostname (*.neon.tech).`);
  }
  if (host.includes("-pooler.")) {
    throw fail(
      `${label} must use the direct (non-pooler) Neon hostname.`
    );
  }
  return host;
}

export function loadHostPins() {
  const fromFile = parseEnvFile(HOSTS_PATH);
  const pins = {};
  for (const mode of DEPLOYMENT_MODES) {
    const key = `${mode.toUpperCase()}_NEON_HOST`;
    const raw = fromFile[key] ?? process.env[`STEP18_${key}`];
    if (!raw) continue;
    rejectPlaceholder(raw, `${key} in .env.hosts`);
    pins[mode] = normalizeDirectHost(raw, `${key} in .env.hosts`);
  }
  const seen = new Map();
  for (const [mode, host] of Object.entries(pins)) {
    const other = seen.get(host);
    if (other && other !== mode) {
      throw fail(
        `Refusing: ${mode} and ${other} are pinned to the same Neon host. Each environment needs its own branch host.`
      );
    }
    seen.set(host, mode);
  }
  return pins;
}

export function directNeonHostForMode(mode) {
  const pin = loadHostPins()[mode];
  if (!pin) {
    const key = `${mode.toUpperCase()}_NEON_HOST`;
    throw fail(
      `No Neon host pinned for ${mode}. Create git-ignored .env.hosts with ${key}=<direct host from the ${mode} branch> (see DEPLOYMENT.md).`
    );
  }
  return pin;
}

export function parsePostgresUrl(raw, label) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw fail(`Invalid database URL for ${label}.`);
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw fail(`Database URL for ${label} must start with postgres://.`);
  }
  if (!parsed.password) {
    throw fail(`Database URL for ${label} has no password.`);
  }
  rejectPlaceholder(parsed.password, `Password for ${label}`);
  return parsed;
}

/**
 * Validate that a target URL belongs to the selected environment:
 * - direct Neon host pinned in .env.hosts for that environment
 * - expected role and database name
 * - no other environment is pinned to the same host
 * Returns the parsed URL; callers must never print it.
 */
export function assertNeonTarget(raw, options) {
  const {
    mode,
    label,
    role,
    database,
    allowPooler = false,
  } = options;
  const url = parsePostgresUrl(raw, label);
  const host = allowPooler
    ? String(url.hostname).trim().toLowerCase().replace(/-pooler\./g, ".")
    : normalizeDirectHost(url.hostname, label);
  if (!allowPooler && url.hostname.toLowerCase().includes("-pooler.")) {
    throw fail(`${label} must use the direct (non-pooler) Neon hostname.`);
  }
  const pinned = directNeonHostForMode(mode);
  if (host !== pinned) {
    throw fail(
      `${label} does not belong to ${mode}: its host is not the ${mode} host pinned in .env.hosts. Refusing to cross environments.`
    );
  }
  if (url.username !== role) {
    throw fail(`${label} must connect as ${role} for ${mode}.`);
  }
  const actualDatabase = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (actualDatabase !== database) {
    throw fail(
      `${label} must target database "${database}" for ${mode}.`
    );
  }
  return { url, host };
}

export function assertTenantBindingTarget(mode, binding, raw, options = {}) {
  if (!BINDING_PATTERN.test(binding)) {
    throw fail(`Unknown database binding name: ${binding}`);
  }
  const spec = TENANT_BINDINGS[binding];
  if (!spec) {
    throw fail(
      `No database layout is configured for binding ${binding}; add it to TENANT_BINDINGS only after the environment has that database.`
    );
  }
  return assertNeonTarget(raw, {
    mode,
    label: `${binding} owner URL`,
    role: "neondb_owner",
    database: spec.database,
    ...options,
  });
}

export function readTenantUrls(mode) {
  const rawJson =
    process.env.TENANT_DATABASE_URLS ?? process.env.EMBED_TENANT_URLS;
  if (rawJson) {
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw fail(
        "TENANT_DATABASE_URLS must be a JSON object of binding -> owner URL."
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw fail(
        "TENANT_DATABASE_URLS must be a JSON object of binding -> owner URL."
      );
    }
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry) => typeof entry[1] === "string" && entry[1].length > 0
      )
    );
  }
  const path = resolve(STEP_DIR, `.env.${mode}.tenants`);
  return parseEnvFile(path);
}

export function loadValidatedTenantUrls(mode, options = {}) {
  const { requireAll = true, ...targetOptions } = options;
  const urls = readTenantUrls(mode);
  const keys = Object.keys(urls);
  for (const key of keys) {
    if (!BINDING_PATTERN.test(key)) {
      throw fail(`Refusing unknown database binding name: ${key}`);
    }
  }
  const expectedBindings = Object.keys(TENANT_BINDINGS);
  const missing = expectedBindings.filter((binding) => !urls[binding]);
  if (requireAll && missing.length > 0) {
    throw fail(
      `Missing ${missing.join(", ")} for ${mode}. Create git-ignored .env.${mode}.tenants with one owner URL per binding (see .env.example).`
    );
  }
  const present = expectedBindings.filter((binding) => urls[binding]);
  if (present.length === 0) {
    throw fail(
      `No tenant database URLs found for ${mode}. Create git-ignored .env.${mode}.tenants with one owner URL per binding (see .env.example).`
    );
  }
  for (const binding of present) {
    assertTenantBindingTarget(mode, binding, urls[binding], targetOptions);
  }
  return urls;
}

export function requireTenantBindingUrl(mode, binding, options = {}) {
  if (!TENANT_BINDINGS[binding]) {
    throw fail(
      `Unknown database binding ${binding}. Expected one of: ${Object.keys(TENANT_BINDINGS).join(", ")}.`
    );
  }
  const urls = loadValidatedTenantUrls(mode, { requireAll: false, ...options });
  const raw = urls[binding];
  if (!raw) {
    throw fail(
      `Missing ${binding} owner URL for ${mode}. Create git-ignored .env.${mode}.tenants with one owner URL per binding (see .env.example).`
    );
  }
  return assertTenantBindingTarget(mode, binding, raw, options);
}

export function parseBindingOption(args) {
  let binding = "HYPERDRIVE";
  const rest = [];
  let seen = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--binding") {
      const next = args[++i];
      if (!next || next.startsWith("--")) {
        throw fail(
          "Missing value for --binding. Expected HYPERDRIVE or HYPERDRIVE_ENTERPRISE."
        );
      }
      if (seen) throw fail("Pass --binding only once.");
      binding = next;
      seen = true;
    } else if (arg.startsWith("--binding=")) {
      if (seen) throw fail("Pass --binding only once.");
      binding = arg.slice("--binding=".length);
      seen = true;
    } else {
      rest.push(arg);
    }
  }
  if (!TENANT_BINDINGS[binding]) {
    throw fail(
      `Unknown database binding ${binding}. Expected one of: ${Object.keys(TENANT_BINDINGS).join(", ")}.`
    );
  }
  return { binding, rest };
}

export function envFilePath(mode, kind = "vars") {
  if (kind === "tenants") return resolve(STEP_DIR, `.env.${mode}.tenants`);
  switch (mode) {
    case "dev":
      return resolve(STEP_DIR, ".dev.vars");
    case "test":
      return resolve(STEP_DIR, ".dev.vars.test");
    case "staging":
      return resolve(STEP_DIR, ".env.staging");
    case "production":
      return resolve(STEP_DIR, ".env.production");
    default:
      throw fail(`Unknown environment: ${mode}`);
  }
}

export function safeErrorCode(err) {
  if (err && typeof err === "object" && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  if (err && typeof err === "object" && err.safe === true && typeof err.message === "string") {
    return err.message;
  }
  return err instanceof Error ? err.name : "unknown";
}

export function directNeonUrl(target) {
  const direct = new URL(target.url.toString());
  direct.hostname = target.host;
  return direct;
}

export function upsertEnvFileValue(path, key, value) {
  const content = existsSync(path)
    ? readFileSync(path, "utf8").replace(/^\uFEFF/, "")
    : "";
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const kept = content
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith(`${key}=`));
  while (kept.length && kept[kept.length - 1] === "") kept.pop();
  kept.push(`${key}=${value}`);
  writeFileSync(path, kept.join(eol) + eol, "utf8");
}

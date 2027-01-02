// Creates the two staging Hyperdrive configs (shared + enterprise) with caching
// disabled. Reads connector URLs from .env.staging.connector (git-ignored).
//
// Safety: never prints or logs passwords/URLs, including in errors. Skips a
// config when one with the same name already exists. Prints only names and IDs.
// Updates the staging Hyperdrive IDs in cloudflare.config.ts.

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const STEP_DIR = resolve(import.meta.dirname, "..");
const CONNECTOR_ENV = resolve(STEP_DIR, ".env.staging.connector");
const CONFIG_TS = resolve(STEP_DIR, "cloudflare.config.ts");
const MODE = "staging";

const TARGETS = [
  {
    name: "learn-mcp-step-18-staging-hyperdrive",
    binding: "HYPERDRIVE",
    envKey: "HYPERDRIVE_CONNECTOR_URL",
    database: "neondb",
    configKey: "hyperdriveId",
    placeholder: "REPLACE_WITH_STEP_18_STAGING_HYPERDRIVE_ID",
  },
  {
    name: "learn-mcp-step-18-staging-hyperdrive-enterprise",
    binding: "HYPERDRIVE_ENTERPRISE",
    envKey: "HYPERDRIVE_ENTERPRISE_CONNECTOR_URL",
    database: "stockroom_enterprise",
    configKey: "enterpriseHyperdriveId",
    placeholder: "REPLACE_WITH_STEP_18_STAGING_HYPERDRIVE_ENTERPRISE_ID",
  },
];

function safeFail(message) {
  console.error("Error: " + message);
  process.exit(1);
}

function redact(value) {
  // Remove anything that looks like a password or full connection string.
  return String(value)
    .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "[redacted-url]")
    .replace(/"password"\s*:\s*"[^"]*"/gi, '"password":"[redacted]"')
    .replace(/password=[^\s&"]+/gi, "password=[redacted]");
}

function readConnectorUrls() {
  let text;
  try {
    text = readFileSync(CONNECTOR_ENV, "utf8");
  } catch {
    safeFail(`Missing ${CONNECTOR_ENV}. Run set-connector-password.mjs --env staging first.`);
  }
  const map = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.+)$/);
    if (m) map[m[1]] = m[2].trim();
  }
  return map;
}

function parseConnectorUrl(raw, label) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    safeFail(`Invalid ${label} in .env.staging.connector (value not shown).`);
  }
  const password = decodeURIComponent(url.password || "");
  if (!url.hostname || !url.username || !password) {
    safeFail(`Missing host/user/password in ${label} (value not shown).`);
  }
  return { host: url.hostname, user: decodeURIComponent(url.username), password };
}

function runCli(tool, args) {
  // Windows needs a shell for npx.cmd; stdout/stderr are captured and never printed.
  // Never pass secret values into list/read commands.
  const cmd = process.platform === "win32" ? "npx.cmd" : "npx";
  const result = spawnSync(cmd, [tool, ...args], {
    cwd: STEP_DIR,
    encoding: "utf8",
    shell: process.platform === "win32",
    env: process.env,
    windowsHide: true,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

function parseJsonOutput(text) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const objStart = trimmed.indexOf("{");
    const arrStart = trimmed.indexOf("[");
    const starts = [objStart, arrStart].filter((n) => n >= 0);
    if (starts.length === 0) return null;
    const start = Math.min(...starts);
    const candidate = trimmed.slice(start);
    try {
      return JSON.parse(candidate);
    } catch {
      return null;
    }
  }
}

function listExisting() {
  // No secrets in this command; output is parsed, not printed.
  const res = runCli("cf", ["hyperdrive", "list", "--mode", MODE]);
  const combined = `${res.stdout}\n${res.stderr}`;
  const parsed = parseJsonOutput(res.stdout) ?? parseJsonOutput(combined);
  const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.result) ? parsed.result : [];
  const byName = new Map();
  for (const item of items) {
    if (item && typeof item.name === "string" && typeof item.id === "string") {
      byName.set(item.name, item.id);
    }
  }
  return { byName, ok: res.status === 0 || items.length > 0, raw: combined };
}

function extractId(parsed) {
  if (!parsed || typeof parsed !== "object") return null;
  if (typeof parsed.id === "string") return parsed.id;
  if (parsed.result && typeof parsed.result.id === "string") return parsed.result.id;
  if (parsed.hyperdrive && typeof parsed.hyperdrive.id === "string") return parsed.hyperdrive.id;
  return null;
}

function createConfig(target, connector) {
  // Use wrangler flag-based create (no JSON body). Output is captured and never printed.
  const args = [
    "hyperdrive",
    "create",
    target.name,
    "--origin-scheme",
    "postgresql",
    "--origin-host",
    connector.host,
    "--origin-port",
    "5432",
    "--database",
    target.database,
    "--origin-user",
    connector.user,
    "--origin-password",
    connector.password,
    "--caching-disabled",
  ];

  const res = runCli("wrangler", args);
  if (res.status !== 0) {
    // If it already exists, caller will resolve by listing.
    const status = res.error ? "spawn-error" : `exit-${res.status}`;
    safeFail(`Failed to create ${target.name} (${status}). No password/URL was printed.`);
  }
}

function updateConfigTs(replacements) {
  let text = readFileSync(CONFIG_TS, "utf8");
  for (const { placeholder, id } of replacements) {
    if (!text.includes(placeholder)) {
      if (text.includes(id)) continue;
      safeFail(`Placeholder not found in cloudflare.config.ts: ${placeholder}`);
    }
    text = text.replace(placeholder, id);
  }
  writeFileSync(CONFIG_TS, text);
}

function main() {
  const env = readConnectorUrls();
  const existing = listExisting();
  const replacements = [];

  for (const target of TARGETS) {
    const raw = env[target.envKey];
    if (!raw) safeFail(`Missing ${target.envKey} in .env.staging.connector (value not shown).`);
    const connector = parseConnectorUrl(raw, target.envKey);

    const existingId = existing.byName.get(target.name);
    if (existingId) {
      console.log(`${target.name}\t${existingId}\t(existing)`);
      replacements.push({ placeholder: target.placeholder, id: existingId });
      continue;
    }

    createConfig(target, connector);

    const after = listExisting();
    const id = after.byName.get(target.name);
    if (!id) {
      safeFail(`Created ${target.name} but could not read its ID from list (no password/URL printed).`);
    }
    console.log(`${target.name}\t${id}\t(created)`);
    replacements.push({ placeholder: target.placeholder, id: id });
  }

  updateConfigTs(replacements);
  console.log("Updated staging Hyperdrive IDs in cloudflare.config.ts");
}

main();
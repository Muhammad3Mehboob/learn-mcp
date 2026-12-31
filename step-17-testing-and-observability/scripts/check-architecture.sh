#!/usr/bin/env bash
# Architecture boundary check (step 17). Fails (non-zero) on any violation.
#
# WHAT IT CANNOT CATCH (search-based, best-effort):
# - Rule 2: tenant names/keys built by string concatenation that doesn't use the
#   literal "org:" / `getByName(` patterns, or names built in a helper outside
#   src/tenant.ts that this script does not recognize.
# - Rule 3: secrets read via indirection (generic env object passed around and
#   indexed with a dynamic/unknown name), secrets under unexpected names, or
#   secrets re-exported from an allowed module and read elsewhere as a value.
#   It catches obvious literal patterns only (process.env, env.<SECRET_NAME>,
#   workerEnv[...] / direct BETTER_AUTH_SECRET / CONFIRMATION_HMAC_KEY reads).
#   It ignores comments and .d.ts type declarations.
# - Rule 4: obfuscated/dynamic specifiers not literally containing "pg".
# - Rule 5: a tool input schema that accepts orgId/userId/tenantId via
#   z.any()/z.record()/passthrough/spread or a variable not literally named in
#   the registerTool inputSchema object. It catches literal orgId/userId/tenantId
#   zod property declarations inside an inputSchema block.
# - General: it does not understand TypeScript semantics/import graphs; it is a
#   text search. It also does not prove the absence of a violation.
#
# It FAILS (not passes) if a required folder is missing or a search errors.

set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

node --input-type=commonjs - <<'NODE'
const fs = require('fs');
const path = require('path');

const requiredDirs = ['src', 'widgets', 'scripts'];
let failures = 0;
let searchErrors = 0;

function fail(rule, file, line, text) {
  console.log(`FAIL [${rule}] ${file}:${line}: ${String(text).trim()}`);
  failures++;
}
function searchFail(msg) {
  console.log(`FAIL [search] ${msg}`);
  searchErrors++;
}

for (const d of requiredDirs) {
  if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) {
    fail('structure', d, 0, 'required folder missing');
  }
}

function walk(dir) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (e) { searchFail(`cannot read dir ${dir}: ${e.message}`); return out; }
  for (const ent of entries) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function readLines(file) {
  try { return fs.readFileSync(file, 'utf8').split(/\r?\n/); }
  catch (e) { searchFail(`cannot read ${file}: ${e.message}`); return null; }
}

function rel(p) { return p.split(path.sep).join('/'); }

const srcFiles = fs.existsSync('src') ? walk('src').filter(f => f.endsWith('.ts')) : [];
const widgetFiles = fs.existsSync('widgets') ? walk('widgets').filter(f => /\.(ts|tsx|js|jsx|html)$/.test(f)) : [];

try {
  // Rule 1: only src/tenant.ts may begin/commit/rollback tenant tx or call set_config('app.tenant_id').
  for (const f of srcFiles) {
    const r = rel(f);
    const lines = readLines(f); if (!lines) continue;
    lines.forEach((text, i) => {
      const isSetConfig = /set_config\s*\(/.test(text);
      const isTx = /\bclient\.query\(\s*['"`](begin|commit|rollback)['"`]/i.test(text);
      if ((isSetConfig || isTx) && r !== 'src/tenant.ts') {
        fail('Rule1 tenant-tx/set_config only in src/tenant.ts', r, i + 1, text);
      }
    });
  }

  // Rule 2: only src/tenant.ts may build KV keys / Durable Object names.
  for (const f of srcFiles) {
    const r = rel(f);
    if (r === 'src/tenant.ts') continue;
    const lines = readLines(f); if (!lines) continue;
    lines.forEach((text, i) => {
      if (/`org:\$\{|["']org:/.test(text)) {
        fail('Rule2 KV/DO name built outside src/tenant.ts', r, i + 1, text);
      }
      if (/\.getByName\s*\(/.test(text)) {
        const next = lines[i + 1] || '';
        if (!/tenantObjectName|tenantKey/.test(text) && !/tenantObjectName|tenantKey/.test(next)) {
          fail('Rule2 getByName outside src/tenant.ts must use tenant helper', r, i + 1, text);
        }
      }
    });
  }

  // Rule 3: secrets/env reads limited.
  const allowedSecretReaders = new Set(['src/index.ts', 'src/auth.ts', 'src/auth.generate.ts', 'src/embeddings.ts']);
  for (const f of srcFiles) {
    const r = rel(f);
    if (r.endsWith('.d.ts')) continue; // type declarations, not secret reads
    const lines = readLines(f); if (!lines) continue;
    lines.forEach((text, i) => {
      const trimmed = text.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('*/')) return;
      // actual env/secret reads (not just mentioning a constant name in a comment/string)
      const readsSecret =
        /process\.env\b/.test(text) ||
        /\bworkerEnv\s*\[/.test(text) ||
        /\benv\.(BETTER_AUTH_SECRET|CONFIRMATION_HMAC_KEY)\b/.test(text) ||
        (/\b(BETTER_AUTH_SECRET|CONFIRMATION_HMAC_KEY)\b/.test(text) && /\b(env|workerEnv)\b/.test(text));
      if (!readsSecret) return;
      if (!allowedSecretReaders.has(r)) {
        fail('Rule3 env/secret read outside allowed modules', r, i + 1, text);
      } else if (r === 'src/embeddings.ts') {
        // embeddings.ts may read only EMBEDDER and the AI binding.
        const ok = /EMBEDDER|\bAI\b|process\.env\b/.test(text);
        if (!ok) fail('Rule3 embeddings.ts may read only EMBEDDER/AI binding', r, i + 1, text);
      }
    });
  }

  // Rule 4: pg imports. runtime only in src/db.ts. type-only allowed in db.ts,tenant.ts,tenant-router.ts,index.ts. none elsewhere.
  const typeAllowed = new Set(['src/db.ts','src/tenant.ts','src/tenant-router.ts','src/index.ts']);
  for (const f of [...srcFiles, ...widgetFiles]) {
    const r = rel(f);
    const lines = readLines(f); if (!lines) continue;
    lines.forEach((text, i) => {
      const mentionsPg = /from\s+['"]pg['"]|require\s*\(\s*['"]pg['"]\s*\)|import\s*\(\s*['"]pg['"]\s*\)/.test(text);
      if (!mentionsPg) return;
      const isType = /^\s*import\s+type\b/.test(text);
      if (isType) {
        if (!typeAllowed.has(r)) fail('Rule4 type-only pg import not allowed here', r, i + 1, text);
        return;
      }
      if (r !== 'src/db.ts') {
        fail('Rule4 pg runtime/require/dynamic import not allowed here', r, i + 1, text);
      }
    });
  }

  // Rule 5: no MCP tool input schema may declare orgId/userId/tenantId.
  for (const f of srcFiles) {
    const r = rel(f);
    const lines = readLines(f); if (!lines) continue;
    for (let i = 0; i < lines.length; i++) {
      if (!/\binputSchema\s*:/.test(lines[i])) continue;
      let depth = 0; let started = false;
      for (let j = i; j < Math.min(lines.length, i + 140); j++) {
        const l = lines[j];
        for (const ch of l) { if (ch === '{' || ch === '(') { depth++; started = true; } if (ch === '}' || ch === ')') depth--; }
        const m = l.match(/\b(orgId|userId|tenantId)\s*:\s*z\./);
        if (m) fail('Rule5 tool inputSchema declares tenant identity', r, j + 1, l);
        if (started && depth <= 0) break;
      }
    }
  }
} catch (e) {
  searchFail(`unexpected error: ${e && e.message ? e.message : String(e)}`);
}

if (searchErrors > 0) {
  console.log(`\nArchitecture check: FAILED (${failures} violation(s), ${searchErrors} search error(s)).`);
  process.exit(1);
}
if (failures > 0) {
  console.log(`\nArchitecture check: FAILED (${failures} violation(s)).`);
  process.exit(1);
}
console.log('Architecture check: PASSED (rules 1-5, best-effort search).');
process.exit(0);
NODE

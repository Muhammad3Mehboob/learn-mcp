// Deploy-readiness check for a mode's Build Output.
//
// Two guards, both fail closed:
//   1. cloudflare.config.ts must not still contain REPLACE_WITH_ resource
//      placeholders (dev and test use local placeholder ids, so any
//      REPLACE_WITH_ means the staging or production ids are not filled).
//   2. The Build Output at .cloudflare/output/v1/config.json must record the
//      expected mode, so a staging build can never be deployed as production.
//
// Usage: node scripts/check-deploy-readiness.mjs --mode staging
//        node scripts/check-deploy-readiness.mjs --mode production --output <path>
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = { mode: "staging", output: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--mode") {
      const next = argv[++i];
      if (!next || !["dev", "staging", "production", "test"].includes(next)) {
        fail("--mode expects one of: dev, staging, production, test.");
      }
      options.mode = next;
    } else if (arg === "--output") {
      const next = argv[++i];
      if (!next) fail("Missing value for --output.");
      options.output = next;
    } else {
      fail(`Unexpected argument: ${arg}`);
    }
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const stepDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// 1. No REPLACE_WITH_ placeholders for the mode being deployed.
const configPath = resolve(stepDir, "cloudflare.config.ts");
let configText;
try {
  configText = readFileSync(configPath, "utf8");
} catch {
  fail(`Could not read ${configPath}. Run from the step folder or with the config in place.`);
}
const modeResourceBlock = options.mode === "staging" ? "STAGING_RESOURCES" : options.mode === "production" ? "PRODUCTION_RESOURCES" : null;
if (modeResourceBlock) {
  // Only block on placeholders inside the block for the mode being deployed.
  // (The other mode may still be unprovisioned.)
  const blockRe = new RegExp(`${modeResourceBlock}\\s*:\\s*DeployedResourceIds\\s*=\\s*\\{([\\s\\S]*?)\\};`);
  const block = configText.match(blockRe);
  if (!block) {
    fail(`Could not locate ${modeResourceBlock} in cloudflare.config.ts.`);
  }
  if (/REPLACE_WITH_/.test(block[1])) {
    fail(
      `cloudflare.config.ts still contains REPLACE_WITH_ placeholders in ${modeResourceBlock}; fill the ${options.mode} resource IDs before deploying.`
    );
  }
} else {
  // dev/test: no deployed resource IDs required.
  if (/REPLACE_WITH_/.test(configText)) {
    fail("cloudflare.config.ts still contains REPLACE_WITH_ placeholders.");
  }
}

// 2. The Build Output must record the expected mode.
const outputPath = options.output
  ? resolve(options.output)
  : resolve(stepDir, ".cloudflare/output/v1/config.json");
let outputText;
try {
  outputText = readFileSync(outputPath, "utf8");
} catch {
  fail(`Build Output config not found at ${outputPath}; build with --mode ${options.mode} first.`);
}
let output;
try {
  output = JSON.parse(outputText);
} catch {
  fail(`Build Output config at ${outputPath} is not valid JSON.`);
}
const actualMode = output?.buildContext?.mode;
if (actualMode !== options.mode) {
  fail(
    `Build Output at ${outputPath} records mode "${actualMode ?? "missing"}", expected "${options.mode}"; a ${options.mode} build was not promoted.`
  );
}
console.log(`OK: no REPLACE_WITH_ placeholders in cloudflare.config.ts; Build Output mode is "${options.mode}".`);

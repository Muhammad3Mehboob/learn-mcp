// Fail-closed manual eval gate for Step 18.
// Automated Anthropic eval is not run (cost) and must never be marked passed.
// Production is blocked unless manual results are recorded for the release commit
// and the pass rate has not dropped. Manual approval still required.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const file = resolve(process.cwd(), "evals/manual-results.md");
let text = "";
try {
  text = readFileSync(file, "utf8");
} catch {
  console.error("FAIL: missing evals/manual-results.md (manual eval evidence required).");
  process.exit(1);
}

const errors = [];
if (!/Automated eval is NOT passed/i.test(text) || !/not run \(cost\)/i.test(text)) {
  errors.push("Automated eval must be recorded as not run (cost), never passed.");
}
if (/Automated eval.*\bPASS(ED)?\b/i.test(text) && !/NOT passed/i.test(text)) {
  errors.push("Automated eval must not be marked passed.");
}

const commitMatch = text.match(/Release commit:\s*([0-9a-f]{7,40})/i);
if (!commitMatch) errors.push("Release commit SHA is missing (record the release commit).");

const totalMatch = text.match(/Combined pass rate:\s*(\d+(?:\.\d+)?)%?\s*\((\d+)\s*\/\s*(\d+)\)/i) || text.match(/ChatGPT passed\/total:\s*(\d+)\s*\/\s*(\d+)/i);
const claudeMatch = text.match(/claude\.ai\/Desktop passed\/total:\s*(\d+)\s*\/\s*(\d+)/i);
const chatgptMatch = text.match(/ChatGPT passed\/total:\s*(\d+)\s*\/\s*(\d+)/i);
if (!claudeMatch || !chatgptMatch) {
  errors.push("Manual pass totals missing (need claude.ai/Desktop and ChatGPT passed/total for all 30 prompts).");
} else {
  const claudeTotal = Number(claudeMatch[2]);
  const chatgptTotal = Number(chatgptMatch[2]);
  if (claudeTotal !== 30 || chatgptTotal !== 30) {
    errors.push(`Manual pass must cover all 30 prompts in both clients (got Claude ${claudeTotal}, ChatGPT ${chatgptTotal}).`);
  }
}

const dropMatch = text.match(/Pass rate dropped vs baseline:\s*(yes|no|n\/a|none recorded)/i);
if (!dropMatch) {
  errors.push("Pass-rate drop status missing (yes/no; n/a only when no baseline exists yet).");
} else {
  const v = dropMatch[1].toLowerCase();
  if (v === "yes") errors.push("Pass rate dropped vs baseline; production is blocked.");
}

if (!/Manual pass status:\s*PASS/i.test(text)) {
  errors.push("Manual pass status is not PASS (record manual results before release).");
}

if (errors.length > 0) {
  console.error("FAIL: manual eval gate blocked.");
  for (const e of errors) console.error("- " + e);
  process.exit(1);
}

console.log("OK: manual eval evidence recorded (automated eval not run; manual pass PASS; no pass-rate drop).");
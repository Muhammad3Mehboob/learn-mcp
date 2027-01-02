#!/usr/bin/env node
/**
 * Compare MCP tool results with verification/oracle.md.
 *
 * Does NOT compute oracle answers. Reads oracle.md and only compares cases
 * whose answer is filled in (no TODO). Cases left as TODO are reported as
 * "not run".
 *
 * Usage (env vars, no secrets on the command line):
 *   MCP_URL=https://.../mcp \
 *   MCP_TOKEN_A=<token for Company A user> \
 *   MCP_TOKEN_B=<token for Company B user> \
 *   node scripts/verify-oracle-mcp.mjs
 *
 * Tokens are used only in Authorization headers and are never printed.
 */
import fs from "node:fs";

const oraclePath = new URL("../verification/oracle.md", import.meta.url);
const mcpUrl = process.env.MCP_URL;
const tokenA = process.env.MCP_TOKEN_A;
const tokenB = process.env.MCP_TOKEN_B;

function die(msg) {
  console.error(msg);
  process.exit(1);
}

if (!mcpUrl) die("MCP_URL is required.");
if (!tokenA || !tokenB) die("MCP_TOKEN_A and MCP_TOKEN_B are required (test users; never printed).");

const md = fs.readFileSync(oraclePath, "utf8");
const rows = [];
for (const line of md.split(/\r?\n/)) {
  const m = line.match(/^\|\s*(\d+)\s*\|([^|]+)\|([^|]+)\|([^|]+)\|([^|]*)\|?$/);
  if (m) {
    rows.push({
      id: m[1].trim(),
      type: m[2].trim(),
      question: m[3].trim(),
      answer: m[4].trim(),
      how: m[5].trim(),
    });
  }
}

async function mcpCall(token, name, args) {
  const body = {
    jsonrpc: "2.0",
    id: `oracle-${Date.now()}-${Math.random()}`,
    method: "tools/call",
    params: { name, arguments: args },
  };
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  // handle SSE or JSON
  const jsonLine = text.split(/\r?\n/).find((l) => l.startsWith("data: "));
  const payload = jsonLine ? JSON.parse(jsonLine.slice(6)) : JSON.parse(text);
  return { status: res.status, payload };
}

function isTodo(v) {
  return !v || /^todo\b/i.test(v) || v === "TODO";
}

const results = [];
for (const row of rows) {
  if (isTodo(row.answer)) {
    results.push({ id: row.id, status: "not run", reason: "oracle answer is TODO (fill it in yourself)" });
    continue;
  }
  // This script intentionally does not guess tool names/args from the question.
  // Map each filled case explicitly below before running.
  results.push({
    id: row.id,
    status: "not run",
    reason: "no tool mapping for this case (add an explicit mapping in scripts/verify-oracle-mcp.mjs)",
  });
}

const passed = results.filter((r) => r.status === "pass").length;
const failed = results.filter((r) => r.status === "fail").length;
const notRun = results.filter((r) => r.status === "not run").length;

console.log(JSON.stringify({ summary: { passed, failed, notRun, total: results.length }, results }, null, 2));
if (failed > 0) process.exit(1);

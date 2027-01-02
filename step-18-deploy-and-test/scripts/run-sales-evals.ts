/**
 * Step 18 eval runner (npm run evals -- --env <mode>).
 *
 * Runs against a live MCP server in the selected environment (dev, staging or
 * production). The environment is required, and the MCP URL's origin must
 * match the address approved for that environment in src/deployment.ts.
 *
 * Two parts (per README):
 * 1) Choice-only eval: read tool definitions from the server's tools/list,
 *    send each prompt to the Claude API with those definitions, and check which
 *    tool and arguments the model chooses, without running anything.
 * 2) Short read-only MCP connector run: attach the server through the
 *    Claude API MCP connector for a small read-only subset. This really runs
 *    tools and returns no widgets.
 *
 * Requires ANTHROPIC_API_KEY in the environment or the selected environment's
 * env file (.dev.vars for dev, .env.staging for staging, .env.production for
 * production). If missing, writes a results template and exits 0 with a clear
 * message (manual pass still required) unless the run is strict: pass
 * --require-key or set CI=true, in which case it fails instead of writing a
 * template.
 *
 * Tool definitions are read from the selected environment's /mcp endpoint:
 *   dev        http://localhost:5173/mcp
 *   staging    https://learn-mcp-step-18-staging.mehboobmuhammad125.workers.dev/mcp
 *   production https://learn-mcp-step-18.mehboobmuhammad125.workers.dev/mcp
 * Set EVAL_MCP_URL (or legacy STAGING_MCP_URL) only to the same origin, for
 * example when the dev server uses another local port.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { publicOriginFor } from "../src/deployment";
import {
  envFilePath,
  fail,
  parseEnvFile,
  requireOperatorEnvironment,
  safeErrorCode,
} from "./operator-env.mjs";

type EvalMode = "dev" | "staging" | "production";

type EvalCase = {
  id: string;
  prompt: string;
  expectedTool: string;
  expectedArguments: Record<string, unknown>;
  expectedWidget: string | null;
};

function loadEnvValue(mode: EvalMode, name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  const value = parseEnvFile(envFilePath(mode))[name];
  if (!value) return undefined;
  if (/REPLACE_WITH|replace_with|TODO_/i.test(value)) return undefined;
  return value;
}

function resolveMcpUrl(mode: EvalMode): string {
  const expectedOrigin = publicOriginFor(mode);
  const raw =
    loadEnvValue(mode, "EVAL_MCP_URL") ??
    loadEnvValue(mode, "STAGING_MCP_URL") ??
    `${expectedOrigin}/mcp`;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw fail("EVAL_MCP_URL is not a valid URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw fail("EVAL_MCP_URL must use http:// or https://.");
  }
  if (parsed.username || parsed.password) {
    throw fail(
      "Do not put credentials in EVAL_MCP_URL; use EVAL_ACCESS_TOKEN instead."
    );
  }
  if (parsed.origin !== expectedOrigin) {
    throw fail(
      `Refusing: the eval MCP URL for ${mode} must use ${expectedOrigin}.`
    );
  }
  if (parsed.pathname !== "/mcp") {
    throw fail(
      `Refusing: the eval MCP URL for ${mode} must point to /mcp.`
    );
  }
  return parsed.toString();
}

async function mcpToolsList(url: string, token?: string): Promise<any[]> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const text = await res.text();
  // Parse SSE or JSON.
  const dataLine = text.split("\n").find((l) => l.trim().startsWith("data: "));
  const payload = dataLine ? JSON.parse(dataLine.trim().slice(6)) : JSON.parse(text);
  return payload?.result?.tools ?? [];
}

function normalizeArgs(v: unknown): string {
  return JSON.stringify(v ?? {}, Object.keys((v ?? {}) as object).sort());
}

async function runChoiceOnly(cases: EvalCase[], tools: any[], apiKey: string) {
  const model = process.env.ANTHROPIC_MODEL || "claude-sonnet-4-5";
  const toolDefs = tools.map((t) => ({
    name: t.name,
    description: t.description ?? "",
    input_schema: t.inputSchema ?? t.input_schema ?? { type: "object", properties: {} },
  }));
  const rows: string[] = [];
  rows.push("| id | expected tool | chosen tool | args match | widget (catalog) | pass |");
  rows.push("|---|---|---|---:|---|---:|");
  let passed = 0;
  for (const c of cases) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: 512,
        temperature: 0,
        tools: toolDefs,
        messages: [{ role: "user", content: c.prompt }],
      }),
    });
    const body = await res.json() as any;
    const toolUse = (body.content ?? []).find((b: any) => b.type === "tool_use");
    const chosen = toolUse?.name ?? "(no tool)";
    const chosenArgs = toolUse?.input ?? {};
    const toolOk = chosen === c.expectedTool;
    const argsOk = normalizeArgs(chosenArgs) === normalizeArgs(c.expectedArguments);
    const ok = toolOk && argsOk;
    if (ok) passed++;
    rows.push(`| ${c.id} | ${c.expectedTool} | ${chosen} | ${argsOk ? "yes" : "no"} | ${c.expectedWidget ?? "none"} | ${ok ? "PASS" : "FAIL"} |`);
    console.log(`${c.id} ${ok ? "PASS" : "FAIL"} expected=${c.expectedTool} chosen=${chosen}`);
  }
  return { rows, passed, total: cases.length };
}

const READ_ONLY_CONNECTOR_IDS = new Set(["E01", "E02", "E04", "E06", "E09", "E12", "E16", "E23"]);

async function runConnectorReadOnly(cases: EvalCase[], apiKey: string, mcpUrl: string, token?: string) {
  const model = process.env.ANTHROPIC_MODEL || "claude-sonnet-4-5";
  const subset = cases.filter((c) => READ_ONLY_CONNECTOR_IDS.has(c.id));
  const rows: string[] = [];
  rows.push("| id | expected tool | tools called | note |");
  rows.push("|---|---|---|---|");
  for (const c of subset) {
    const body: any = {
      model,
      max_tokens: 1024,
      messages: [{ role: "user", content: c.prompt }],
      mcp_servers: [
        {
          type: "url",
          url: mcpUrl,
          name: "stockroom-step18",
          ...(token ? { authorization_token: token } : {}),
        },
      ],
      tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom-step18" }],
    };
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "mcp-client-2025-04-04",
      },
      body: JSON.stringify(body),
    });
    const json = await res.json() as any;
    const names = (json.content ?? [])
      .filter((b: any) => b.type === "mcp_tool_use" || b.type === "tool_use")
      .map((b: any) => b.name)
      .join(", ") || "(none)";
    rows.push(`| ${c.id} | ${c.expectedTool} | ${names} | ${(json.stop_reason ?? "")} |`);
    console.log(`connector ${c.id} -> ${names}`);
  }
  return rows;
}

async function main() {
  const { mode, args } = requireOperatorEnvironment(process.argv.slice(2));
  if (mode === "test") {
    throw fail(
      "The eval runner targets a live MCP server. Use --env dev, staging or production."
    );
  }
  // `--require-key` makes a missing ANTHROPIC_API_KEY a hard failure (CI).
  // GitHub Actions sets CI=true, so the same strictness applies there.
  let requireKey = false;
  const rest: string[] = [];
  for (const arg of args) {
    if (arg === "--require-key") {
      requireKey = true;
    } else {
      rest.push(arg);
    }
  }
  if (rest.length > 0) {
    throw fail(`Unexpected argument: ${rest[0]}`);
  }
  const strict = requireKey || process.env.CI === "true";
  const evalMode = mode as EvalMode;
  const mcpUrl = resolveMcpUrl(evalMode);
  const cases = JSON.parse(readFileSync(resolve(process.cwd(), "evals/sales-tools.json"), "utf8")) as EvalCase[];
  const apiKey = loadEnvValue(evalMode, "ANTHROPIC_API_KEY");
  const token = loadEnvValue(evalMode, "EVAL_ACCESS_TOKEN");
  mkdirSync(resolve(process.cwd(), "evals"), { recursive: true });

  const header = [
    "# Step 18 eval results",
    "",
    `Environment: ${evalMode}`,
    `MCP URL: ${mcpUrl}`,
    "",
    "Choice-only eval: tool choice and arguments are checked; no tool is executed.",
    "Widget column records the expected widget from the tool catalog (manual visual check still required).",
    "",
  ];

  if (!apiKey) {
    if (strict) {
      console.error(
        `ANTHROPIC_API_KEY is not set for ${evalMode}; refusing to write a results template in strict mode (set the CI secret, or unset CI and do not pass --require-key for a manual pass).`
      );
      process.exit(1);
    }
    const msg = [
      ...header,
      "## Choice-only (automated)",
      "SKIPPED: ANTHROPIC_API_KEY not set in the environment or the selected environment's env file. Run the manual pass in Claude and ChatGPT and record results below.",
      "",
      "## Manual pass (Claude / ChatGPT)",
      "| id | prompt | expected tool | claude | chatgpt | notes |",
      "|---|---|---|---|---|---|",
      ...cases.map((c) => `| ${c.id} | ${c.prompt.replace(/\|/g, "\\|")} | ${c.expectedTool} |  |  |  |`),
      "",
      "## Read-only MCP connector run",
      "SKIPPED: no ANTHROPIC_API_KEY. Manual pass required.",
      "",
    ].join("\n");
    writeFileSync(resolve(process.cwd(), "evals/results.md"), msg);
    console.log(`ANTHROPIC_API_KEY not set for ${evalMode}. Wrote evals/results.md template. Manual pass in Claude and ChatGPT is still required.`);
    return;
  }

  // Choice-only: read tool definitions from tools/list.
  let tools: any[] = [];
  try {
    tools = await mcpToolsList(mcpUrl, token);
    console.log(`Environment ${evalMode}: loaded ${tools.length} tools from ${mcpUrl}`);
  } catch (err) {
    console.error(`Could not read tools/list from ${mcpUrl}: ${(err as Error).message}`);
    console.error(`Start the ${evalMode} server or set EVAL_MCP_URL/EVAL_ACCESS_TOKEN for ${evalMode}, then re-run.`);
    process.exitCode = 1;
    return;
  }
  if (tools.length === 0) {
    console.error("tools/list returned no tools; check the server URL and EVAL_ACCESS_TOKEN.");
    process.exitCode = 1;
    return;
  }

  const { rows, passed, total } = await runChoiceOnly(cases, tools, apiKey);

  // Part 2: short read-only connector run (real tool execution, no widgets).
  let connectorRows: string[] = ["(not run)"];
  try {
    connectorRows = await runConnectorReadOnly(cases, apiKey, mcpUrl, token);
  } catch (err) {
    connectorRows = [`Connector run failed: ${(err as Error).message}`];
  }

  const out = [
    ...header,
    "## Choice-only (automated)",
    `Passed ${passed}/${total}.`,
    "",
    ...rows,
    "",
    "## Read-only MCP connector run (real tool calls, no widgets)",
    "Read-only subset only; write tools excluded.",
    "",
    ...connectorRows,
    "",
    "## Manual pass (Claude / ChatGPT)",
    "Record first-pass and final pass/fail for each prompt in claude.ai/Claude Desktop and ChatGPT. Check widgets visually.",
    "",
  ].join("\n");
  writeFileSync(resolve(process.cwd(), "evals/results.md"), out);
  console.log(`Wrote evals/results.md for ${evalMode} (${passed}/${total} passed).`);
}

main().catch((err) => {
  console.error(`evals failed: ${safeErrorCode(err)}`);
  process.exitCode = 1;
});

/**
 * Step 17 eval runner (npm run evals).
 *
 * Two parts (per README):
 * 1) Choice-only eval: read tool definitions from the server's tools/list,
 *    send each prompt to the Claude API with those definitions, and check which
 *    tool and arguments the model chooses, without running anything.
 * 2) Short read-only MCP connector run: attach the staging server through the
 *    Claude API MCP connector for a small read-only subset. This really runs
 *    tools and returns no widgets.
 *
 * Requires ANTHROPIC_API_KEY in env or .dev.vars. If missing, writes a results
 * template and exits 0 with a clear message (manual pass still required).
 *
 * Tool definitions are read from a live MCP server URL (STAGING_MCP_URL env or
 * .dev.vars STAGING_MCP_URL, e.g. https://...workers.dev/mcp) via tools/list.
 * If no URL is set, falls back to a local dev server URL http://127.0.0.1:8787/mcp.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

type EvalCase = {
  id: string;
  prompt: string;
  expectedTool: string;
  expectedArguments: Record<string, unknown>;
  expectedWidget: string | null;
};

function loadDotVar(name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  for (const file of [".dev.vars", ".env"]) {
    const p = resolve(process.cwd(), file);
    if (!existsSync(p)) continue;
    for (const raw of readFileSync(p, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      if (line.slice(0, eq).trim() !== name) continue;
      const v = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
      if (v && !v.includes("replace_with") && !v.includes("TODO_")) return v;
    }
  }
  return undefined;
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

async function runConnectorReadOnly(cases: EvalCase[], apiKey: string, stagingUrl: string, token?: string) {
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
          url: stagingUrl,
          name: "stockroom-step17",
          ...(token ? { authorization_token: token } : {}),
        },
      ],
      tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom-step17" }],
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
  const cases = JSON.parse(readFileSync(resolve(process.cwd(), "evals/sales-tools.json"), "utf8")) as EvalCase[];
  const apiKey = loadDotVar("ANTHROPIC_API_KEY");
  const stagingUrl = loadDotVar("STAGING_MCP_URL") || "http://127.0.0.1:8787/mcp";
  const token = loadDotVar("EVAL_ACCESS_TOKEN");
  mkdirSync(resolve(process.cwd(), "evals"), { recursive: true });

  const header = [
    "# Step 17 eval results",
    "",
    "Choice-only eval: tool choice and arguments are checked; no tool is executed.",
    "Widget column records the expected widget from the tool catalog (manual visual check still required).",
    "",
  ];

  if (!apiKey) {
    const msg = [
      ...header,
      "## Choice-only (automated)",
      "SKIPPED: ANTHROPIC_API_KEY not set in env or .dev.vars. Run the manual pass in Claude and ChatGPT and record results below.",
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
    console.log("ANTHROPIC_API_KEY not set. Wrote evals/results.md template. Manual pass in Claude and ChatGPT is still required.");
    return;
  }

  // Choice-only: read tool definitions from tools/list.
  let tools: any[] = [];
  try {
    tools = await mcpToolsList(stagingUrl, token);
    console.log(`Loaded ${tools.length} tools from ${stagingUrl}`);
  } catch (err) {
    console.error(`Could not read tools/list from ${stagingUrl}: ${(err as Error).message}`);
    console.error("Start the local dev server (npm run dev) or set STAGING_MCP_URL/EVAL_ACCESS_TOKEN, then re-run.");
    process.exitCode = 1;
    return;
  }
  if (tools.length === 0) {
    console.error("tools/list returned no tools; check STAGING_MCP_URL and EVAL_ACCESS_TOKEN.");
    process.exitCode = 1;
    return;
  }

  const { rows, passed, total } = await runChoiceOnly(cases, tools, apiKey);

  // Part 2: short read-only connector run (real tool execution, no widgets).
  let connectorRows: string[] = ["(not run)"];
  try {
    connectorRows = await runConnectorReadOnly(cases, apiKey, stagingUrl, token);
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
  console.log(`Wrote evals/results.md (${passed}/${total} passed).`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

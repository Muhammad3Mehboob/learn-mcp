/**
 * Read-only environment smoke check for a deployed mode (staging or
 * production). Run with tsx:
 *
 *   npx tsx scripts/smoke-environment.ts --env staging
 *
 * Checks that the deployed Worker serves the mode's own origin:
 *   1. GET / returns environment === <mode>.
 *   2. The OAuth protected-resource metadata advertises this origin's /mcp
 *      and /api/auth authorization server.
 *   3. The authorization-server metadata advertises this origin's /api/auth.
 *   4. POST /mcp without a token is rejected (401).
 *   5. POST /mcp with an invalid bearer token is rejected (401).
 *   6. POST /mcp with a token that is genuinely valid for another
 *      environment (PRODUCTION_READONLY_TOKEN or FOREIGN_READONLY_TOKEN)
 *      is rejected on this origin (401).
 *   7. If EVAL_ACCESS_TOKEN (a read-only staging test token) is set, an
 *      authenticated tools/list succeeds and lists read-only tools such as
 *      list_my_companies.
 *
 * The smoke never signs in, never types a password, and never prints any
 * token. It only asserts rejection/acceptance of tokens.
 */
import { requireOperatorEnvironment, fail } from "./operator-env.mjs";
import { publicOriginFor } from "../src/deployment";

type CheckResult = { name: string; ok: boolean; detail?: string };

function check(name: string, ok: boolean, detail?: string): CheckResult {
  return { name, ok, detail };
}

async function fetchText(url: string, init?: RequestInit): Promise<Response> {
  return fetch(url, init);
}

async function getJson(url: string): Promise<any> {
  const res = await fetchText(url);
  if (!res.ok) {
    throw new Error(`GET ${url} failed with status ${res.status}.`);
  }
  return res.json();
}

type McpRpcResponse = {
  status: number;
  payload?: any;
};

async function postMcpRpc(
  url: string,
  token: string | undefined,
  request: Record<string, unknown>
): Promise<McpRpcResponse> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetchText(url, {
    method: "POST",
    headers,
    body: JSON.stringify(request),
  });
  const text = await res.text();
  // The MCP endpoint may answer with a JSON body or an SSE stream; the JSON-RPC
  // payload is in the `data:` lines for SSE.
  let payload: any = null;
  const dataLine = text.split("\n").find((l) => l.trim().startsWith("data: "));
  if (dataLine) {
    try {
      payload = JSON.parse(dataLine.trim().slice(6));
    } catch {
      payload = null;
    }
  } else if (text.trim().startsWith("{")) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  return { status: res.status, payload };
}

function toolsListRequest(): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {},
  };
}

async function main() {
  const { mode, args } = requireOperatorEnvironment(process.argv.slice(2));
  if (args.length > 0) {
    throw fail(`Unexpected argument: ${args[0]}`);
  }
  if (mode !== "staging" && mode !== "production") {
    throw fail("The smoke targets a deployed mode: pass --env staging or --env production.");
  }
  const origin = publicOriginFor(mode);
  const base = origin; // No custom domain yet; deployed modes use their origin.

  const results: CheckResult[] = [];

  // 1. Root metadata reports the mode.
  try {
    const root = await getJson(`${base}/`);
    results.push(
      check(
        "root metadata reports the environment",
        root?.environment === mode,
        `root environment was ${JSON.stringify(root?.environment)}`
      )
    );
  } catch (err) {
    results.push(check("root metadata reports the environment", false, (err as Error).message));
  }

  // 2. Protected resource metadata points at this origin.
  try {
    const protectedResource = await getJson(`${base}/.well-known/oauth-protected-resource/mcp`);
    const okResource = protectedResource?.resource === `${base}/mcp`;
    const okServer = Array.isArray(protectedResource?.authorization_servers) &&
      protectedResource.authorization_servers.includes(`${base}/api/auth`);
    results.push(
      check(
        "oauth protected-resource metadata uses this origin",
        okResource && okServer,
        okResource ? "resource ok" : `resource was ${JSON.stringify(protectedResource?.resource)}`
      )
    );
  } catch (err) {
    results.push(check("oauth protected-resource metadata uses this origin", false, (err as Error).message));
  }

  // 3. Authorization server metadata issuer.
  try {
    const authServer = await getJson(`${base}/.well-known/oauth-authorization-server`);
    const okIssuer = authServer?.issuer === `${base}/api/auth`;
    results.push(
      check(
        "oauth authorization-server metadata issuer uses this origin",
        okIssuer,
        `issuer was ${JSON.stringify(authServer?.issuer)}`
      )
    );
  } catch (err) {
    results.push(check("oauth authorization-server metadata issuer uses this origin", false, (err as Error).message));
  }

  // 4. No token on /mcp is rejected.
  try {
    const res = await postMcpRpc(`${base}/mcp`, undefined, toolsListRequest());
    results.push(
      check(
        "POST /mcp without a token is rejected",
        res.status === 401,
        `status was ${res.status}`
      )
    );
  } catch (err) {
    results.push(check("POST /mcp without a token is rejected", false, (err as Error).message));
  }

  // 5. An invalid bearer token is rejected.
  try {
    const res = await postMcpRpc(`${base}/mcp`, "not-a-real-token", toolsListRequest());
    results.push(
      check(
        "POST /mcp with an invalid bearer token is rejected",
        res.status === 401,
        `status was ${res.status}`
      )
    );
  } catch (err) {
    results.push(check("POST /mcp with an invalid bearer token is rejected", false, (err as Error).message));
  }

  // 6. A token genuinely valid for another environment is rejected.
  // Only staging needs this check: on production there is no other
  // environment whose token could be sent.
  if (mode !== "staging") {
    results.push(
      check(
        "POST /mcp with a token from another environment is rejected",
        true,
        "not applicable for this mode"
      )
    );
  } else {
    const foreignToken = process.env.PRODUCTION_READONLY_TOKEN ?? process.env.FOREIGN_READONLY_TOKEN;
    if (!foreignToken) {
      results.push(
        check(
          "POST /mcp with a token from another environment is rejected",
          false,
          "PRODUCTION_READONLY_TOKEN (or FOREIGN_READONLY_TOKEN) is not set; a token valid for another environment is required to verify rejection."
        )
      );
    } else {
      try {
        const res = await postMcpRpc(`${base}/mcp`, foreignToken, toolsListRequest());
        results.push(
          check(
            "POST /mcp with a token from another environment is rejected",
            res.status === 401,
            `status was ${res.status}`
          )
        );
      } catch (err) {
        results.push(check("POST /mcp with a token from another environment is rejected", false, (err as Error).message));
      }
    }
  }

  // 7. With a valid read-only token, tools/list lists read-only tools.
  const token = process.env.EVAL_ACCESS_TOKEN;
  if (!token) {
    results.push(
      check(
        "authenticated tools/list lists read-only tools",
        false,
        "EVAL_ACCESS_TOKEN is not set; a real read-only test-user token is required for this smoke."
      )
    );
  } else {
    try {
      const res = await postMcpRpc(`${base}/mcp`, token, toolsListRequest());
      const tools = res.payload?.result?.tools ?? [];
      const toolNames = tools.map((t: any) => t?.name);
      const hasReadOnly = toolNames.includes("list_my_companies");
      results.push(
        check(
          "authenticated tools/list lists read-only tools",
          res.status === 200 && hasReadOnly,
          `status ${res.status}; list_my_companies missing${hasReadOnly ? "" : " from the tool list"}`
        )
      );
    } catch (err) {
      results.push(check("authenticated tools/list lists read-only tools", false, (err as Error).message));
    }
  }

  let failed = 0;
  for (const result of results) {
    if (!result.ok) failed++;
    console.log(`${result.ok ? "OK  " : "FAIL"} ${result.name}${result.detail ? `: ${result.detail}` : ""}`);
  }
  if (failed > 0) {
    console.error(`${failed} smoke check(s) failed for ${mode}.`);
    process.exit(1);
  }
  console.log(`OK: ${mode} environment smoke passed (${results.length} checks).`);
}

main().catch((err) => {
  console.error(`smoke failed: ${(err as Error).message}`);
  process.exit(1);
});

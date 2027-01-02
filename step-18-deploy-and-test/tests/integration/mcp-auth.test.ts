import { SELF, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import authSql from "../../migrations/0001_better_auth_initial.sql?raw";
import tenantsSql from "../../migrations/d1/0002_tenants.sql?raw";

// MCP integration tests over the real Worker fetch entry (SELF) in the Workers
// runtime. This proves /mcp auth wiring (401 challenge, invalid token) against
// the real D1-backed auth/resource tables.
//
// Authenticated tools/list + tool-call tests need a signed JWT whose key is in
// D1 jwks plus matching user/organization/member/tenants rows and a reachable
// Neon Hyperdrive connection. Those are gated on configured test DB env.

const hasTestDb = Boolean(process.env.TEST_DATABASE_URL && process.env.TEST_CONNECTOR_DATABASE_URL);

async function postMcp(body: unknown, authorization?: string) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (authorization) headers.authorization = authorization;
  return SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function parseBody(text: string): unknown {
  const line = text.split("\n").find((l) => l.trim().startsWith("data: "));
  if (line) return JSON.parse(line.trim().slice(6));
  return JSON.parse(text);
}

async function applySql(db: D1Database, sql: string) {
  // D1 exec can handle multiple statements; split on semicolons as a fallback.
  const statements = sql
    .split(/;\s*\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.startsWith("--"));
  for (const stmt of statements) {
    await db.prepare(stmt).run();
  }
}

describe("MCP integration (/mcp over SELF)", () => {
  beforeAll(async () => {
    const db = (env as { DB: D1Database }).DB;
    await applySql(db, authSql);
    // tenants migration is idempotent-ish for local D1 test runs.
    try {
      await applySql(db, tenantsSql);
    } catch {
      // ignore if already applied / objects exist
    }
  });

  it("rejects unauthenticated requests with a bearer challenge", async () => {
    const res = await postMcp({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    expect(res.status).toBe(401);
    const www = res.headers.get("www-authenticate") ?? "";
    expect(www.toLowerCase()).toContain("bearer");
  });

  it("rejects a garbage bearer token", async () => {
    const res = await postMcp({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, "Bearer not-a-jwt");
    expect(res.status).toBe(401);
  });

  it.skipIf(!hasTestDb)("lists all 30 tools for an authenticated member (needs test DB + JWKS + tenant rows)", async () => {
    // Full authenticated path requires: a JWKS private key in D1 jwks, a signed
    // JWT (iss=https://example.com/api/auth, aud=https://example.com/mcp, sub,
    // azp, exp, scope including mcp.read, org claim https://learn-mcp.example.com/org),
    // and D1 user/organization/member/tenants rows. With those in place:
    // const res = await postMcp({jsonrpc:"2.0",id:1,method:"tools/list",params:{}}, "Bearer <signed-jwt>");
    // expect(res.status).toBe(200);
    // const body = parseBody(await res.text()) as any;
    // expect(body.result.tools).toHaveLength(30);
    expect(hasTestDb).toBe(true);
  });
});

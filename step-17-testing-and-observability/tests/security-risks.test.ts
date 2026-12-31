import { describe, it, expect, vi } from "vitest";
import { makeSignature } from "better-auth/crypto";
import worker, { MCP_SERVER_INSTRUCTIONS } from "../src/index";
import { createAuthConfig } from "../src/auth";
import { parseClientRegistrationBody } from "../src/dcr";
import { validateWebhookUrlForDelivery } from "../src/event-outbox";

const BASE_URL = "https://learn-mcp-step-17.workers.dev";
const SECRET = "test-secret-at-least-32-chars-long";

function fakeD1(options?: {
  client?: { name?: string | null; redirectUris?: string; disabled?: number | null } | null;
  recentRegistrations?: number;
}) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const db = {
    calls,
    prepare(sql: string) {
      const stmt = {
        _sql: sql,
        _params: [] as unknown[],
        bind(...params: unknown[]) {
          stmt._params = params;
          return stmt;
        },
        async first<T>() {
          calls.push({ sql, params: stmt._params });
          if (/from\s+oauthClient\s+where\s+clientId/i.test(sql)) {
            return (options?.client ?? null) as T | null;
          }
          if (/count\(\*\)\s+as\s+c\s+from\s+oauthClient/i.test(sql)) {
            return { c: options?.recentRegistrations ?? 0 } as T;
          }
          if (/from\s+oauthResource/i.test(sql)) return { id: "res-1" } as T;
          return null as T | null;
        },
        async run() {
          calls.push({ sql, params: stmt._params });
          return { success: true };
        },
        async all<T>() {
          calls.push({ sql, params: stmt._params });
          return { results: [] as T[] };
        },
      };
      return stmt;
    },
  };
  return db;
}

function env(overrides: Record<string, unknown> = {}) {
  return {
    DB: fakeD1(),
    BETTER_AUTH_SECRET: SECRET,
    BETTER_AUTH_URL: BASE_URL,
    ...overrides,
  } as unknown as Env;
}

describe("R-1 / R-8: dynamic client registration is strict and does not expose management APIs", () => {
  it("rejects unsafe or malformed redirect URIs and metadata", () => {
    const bads = [
      { redirect_uris: ["http://evil.example.com/cb"] },
      { redirect_uris: ["https://good.example.com/cb#frag"] },
      { redirect_uris: ["javascript:alert(1)"] },
      { redirect_uris: ["https://user@example.com/cb"] },
      { redirect_uris: [] },
      { redirect_uris: ["https://good.example.com/cb"], token_endpoint_auth_method: "client_secret_post" },
      { redirect_uris: ["https://good.example.com/cb"], grant_types: ["client_credentials"] },
      { redirect_uris: ["https://good.example.com/cb"], response_types: ["token"] },
      { redirect_uris: ["https://good.example.com/cb"], scope: "mcp.read mcp.admin_not_real" },
    ];
    for (const body of bads) {
      const result = parseClientRegistrationBody(JSON.stringify(body));
      expect(result.ok, JSON.stringify(body)).toBe(false);
    }
  });

  it("accepts a public loopback/https client and normalizes scopes", () => {
    const result = parseClientRegistrationBody(
      JSON.stringify({
        redirect_uris: ["http://localhost:3000/callback", "https://app.example.com/cb"],
        client_name: "My MCP Client",
        scope: "mcp.read mcp.write",
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      })
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.tokenEndpointAuthMethod).toBe("none");
      expect(result.data.clientName).toBe("My MCP Client");
      expect(result.data.scopes).toEqual(["mcp.read", "mcp.write"]);
    }
  });

  it("registers a public client without returning management URI/token or client_secret", async () => {
    const db = fakeD1();
    const res = await worker.fetch(
      new Request(`${BASE_URL}/.well-known/oauth-authorization-server/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Claude",
          redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
          scope: "mcp.read",
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        }),
      }),
      env({ DB: db }),
      {} as ExecutionContext
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.client_id).toMatch(/^mcp-client-/);
    expect(body.client_secret).toBeUndefined();
    expect(body.registration_access_token).toBeUndefined();
    expect(body.registration_client_uri).toBeUndefined();
    expect(body.token_endpoint_auth_method).toBe("none");
    expect(body.scope).toBe("mcp.read");

    const insert = db.calls.find((c) => /INSERT INTO oauthClient/i.test(c.sql));
    expect(insert).toBeTruthy();
    expect(insert!.params[3]).toBe("Claude");
    expect(insert!.params[2]).toBeNull();
  });

  it("rate-limits registration bursts (R-1 mitigation)", async () => {
    const db = fakeD1({ recentRegistrations: 30 });
    const res = await worker.fetch(
      new Request(`${BASE_URL}/.well-known/oauth-authorization-server/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          redirect_uris: ["https://app.example.com/cb"],
          token_endpoint_auth_method: "none",
        }),
      }),
      env({ DB: db }),
      {} as ExecutionContext
    );
    expect(res.status).toBe(429);
  });
});

describe("R-2: consent page shows real client/scope/redirect and has no response-key echo", () => {
  async function signedQuery(params: Record<string, string>) {
    // Reproduce Better Auth's signed oauth_query format (see verifyOAuthQueryParams).
    const qp = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) qp.append(k, v);
    qp.set("exp", String(Math.floor(Date.now() / 1000) + 300));
    // Canonicalization used by the provider: sort params by key then value.
    const sorted = new URLSearchParams([...qp.entries()].sort((a, b) => a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
    const sig = await makeSignature(sorted.toString(), SECRET);
    sorted.set("sig", sig);
    return sorted.toString();
  }

  it("renders the registered client name, scopes and redirect URI", async () => {
    const query = await signedQuery({
      client_id: "mcp-client-1",
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      scope: "mcp.read mcp.write",
      state: "state123",
      response_type: "code",
    });
    const db = fakeD1({
      client: {
        name: "Claude",
        redirectUris: JSON.stringify(["https://claude.ai/api/mcp/auth_callback"]),
        disabled: 0,
      },
    });
    const res = await worker.fetch(
      new Request(`${BASE_URL}/consent?${query}`),
      env({ DB: db }),
      {} as ExecutionContext
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Claude");
    expect(html).toContain("mcp.read");
    expect(html).toContain("mcp.write");
    expect(html).toContain("https://claude.ai/api/mcp/auth_callback");
    expect(html).toContain("Deny");
    expect(html).toContain("Allow access");
    expect(html).not.toContain("Keys:");
  });

  it("rejects a tampered or mismatched redirect URI", async () => {
    const query = await signedQuery({
      client_id: "mcp-client-1",
      redirect_uri: "https://evil.example.com/cb",
      scope: "mcp.read",
      state: "state123",
      response_type: "code",
    });
    const db = fakeD1({
      client: {
        name: "Claude",
        redirectUris: JSON.stringify(["https://claude.ai/api/mcp/auth_callback"]),
        disabled: 0,
      },
    });
    const res = await worker.fetch(
      new Request(`${BASE_URL}/consent?${query}`),
      env({ DB: db }),
      {} as ExecutionContext
    );
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("does not match the registered client");
    expect(html).not.toContain('id="accept"');
    expect(html).not.toContain('id="deny"');
  });

  it("rejects missing/invalid signed query", async () => {
    const db = fakeD1();
    const res = await worker.fetch(
      new Request(`${BASE_URL}/consent?client_id=x&redirect_uri=https://evil.example.com`),
      env({ DB: db }),
      {} as ExecutionContext
    );
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain("invalid or expired");
  });
});

describe("R-3: SSO issuer origins are not globally trusted", () => {
  it("does not trust SSO issuer origin for OAuth consent route", async () => {
    const config = createAuthConfig(
      { prepare: () => ({ bind: () => ({ all: async () => ({ results: [{ issuer: "https://idp.acme.com" }] }), first: async () => null, run: async () => ({}) }) }) } as never,
      SECRET,
      BASE_URL
    ) as unknown as { trustedOrigins: (request?: Request) => Promise<string[]> };
    const origins = await config.trustedOrigins(
      new Request(`${BASE_URL}/api/auth/oauth2/consent`, { method: "POST", headers: { Origin: "https://idp.acme.com" } })
    );
    expect(origins).toEqual([BASE_URL]);
    expect(origins).not.toContain("https://idp.acme.com");
  });
});

describe("R-6: accepted risk remains explicit (email verification off)", () => {
  it("keeps email/password sign-up without email verification by explicit config", () => {
    const config = createAuthConfig(
      { prepare: () => ({ bind: () => ({ all: async () => ({ results: [] }), first: async () => null, run: async () => ({}) }) }) } as never,
      SECRET,
      BASE_URL
    ) as unknown as { emailAndPassword: { enabled: boolean; requireEmailVerification: boolean } };
    expect(config.emailAndPassword.enabled).toBe(true);
    expect(config.emailAndPassword.requireEmailVerification).toBe(false);
  });
});

describe("R-7: refresh token reuse interval is zero", () => {
  it("configures the MCP plugin with refreshTokenReuseInterval = 0", async () => {
    const config = createAuthConfig(
      { prepare: () => ({ bind: () => ({ all: async () => ({ results: [] }), first: async () => null, run: async () => ({}) }) }) } as never,
      SECRET,
      BASE_URL
    ) as unknown as { plugins: unknown[] };
    expect(config.plugins.length).toBeGreaterThan(0);
    // The mcp() option is set in source; assert the literal is present.
    // @ts-expect-error Vite raw import is resolved by vitest, not plain tsc.
    const authSource = (await import("../src/auth.ts?raw")).default as string;
    expect(authSource).toContain("refreshTokenReuseInterval: 0");
  });
});

describe("R-9: webhook delivery DNS validation fails closed", () => {
  it("rejects when DoH lookup fails or returns non-ok", async () => {
    const failingFetcher = vi.fn(async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    const result = await validateWebhookUrlForDelivery("https://hooks.example.com/in", failingFetcher);
    expect(result.ok).toBe(false);
  });

  it("rejects when hostname has no public A/AAAA answers", async () => {
    const emptyFetcher = vi.fn(async () =>
      new Response(JSON.stringify({ Answer: [] }), { status: 200 })
    ) as unknown as typeof fetch;
    const result = await validateWebhookUrlForDelivery("https://hooks.example.com/in", emptyFetcher);
    expect(result.ok).toBe(false);
  });

  it("rejects private DNS answers and accepts public answers", async () => {
    const privateFetcher = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("type=A")) {
        return new Response(JSON.stringify({ Answer: [{ type: 1, data: "127.0.0.1" }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ Answer: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    expect((await validateWebhookUrlForDelivery("https://hooks.example.com/in", privateFetcher)).ok).toBe(false);

    const publicFetcher = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("type=A")) {
        return new Response(JSON.stringify({ Answer: [{ type: 1, data: "93.184.216.34" }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ Answer: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    expect((await validateWebhookUrlForDelivery("https://hooks.example.com/in", publicFetcher)).ok).toBe(true);
  });
});

describe("R-10: custom POST routes require same-origin", () => {
  it("rejects /select-organization POST without Origin", async () => {
    const res = await worker.fetch(
      new Request(`${BASE_URL}/select-organization`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ organizationId: "org-1" }),
      }),
      env(),
      {} as ExecutionContext
    );
    expect(res.status).toBe(403);
  });

  it("rejects /accept-invitation POST with cross-site Origin", async () => {
    const res = await worker.fetch(
      new Request(`${BASE_URL}/accept-invitation?id=inv-1`, {
        method: "POST",
        headers: { Origin: "https://evil.example.com", "content-type": "application/x-www-form-urlencoded" },
        body: "invitationId=inv-1",
      }),
      env(),
      {} as ExecutionContext
    );
    expect(res.status).toBe(403);
  });

  it("rejects /link-sso-provider POST with cross-site Origin", async () => {
    const res = await worker.fetch(
      new Request(`${BASE_URL}/link-sso-provider`, {
        method: "POST",
        headers: { Origin: "https://evil.example.com", "content-type": "application/x-www-form-urlencoded" },
        body: "providerId=x",
      }),
      env(),
      {} as ExecutionContext
    );
    expect(res.status).toBe(403);
  });
});

describe("R-12: server instructions do not disclose tenant identity", () => {
  it("does not mention orgId/role in MCP server instructions", () => {
    expect(MCP_SERVER_INSTRUCTIONS).not.toMatch(/\borgId\b/);
    expect(MCP_SERVER_INSTRUCTIONS).not.toMatch(/\brole\b/);
    expect(MCP_SERVER_INSTRUCTIONS).toContain("company");
  });
});

import { describe, it, expect } from "vitest";
import worker from "../src/index";

// RFC 9728 protected resource metadata for /mcp. The Inspector and other MCP
// clients read this document to find the authorization server. Better Auth's
// issuer is baseURL + "/api/auth" (the `iss` on its OAuth responses), so the
// array must point there; pointing at the origin makes clients discover the
// root metadata with a different issuer and fail RFC 9207 validation.

const ORIGIN = "https://learn-mcp-step-16.example.workers.dev";

interface ProtectedResourceMetadata {
  resource: string;
  authorization_servers: string[];
  authorization_server?: string;
  bearer_methods_supported?: string[];
  scopes_supported?: string[];
}

async function readMetadata(
  requestUrl: string,
  betterAuthUrl: string
): Promise<ProtectedResourceMetadata> {
  const res = await worker.fetch(
    new Request(requestUrl),
    { BETTER_AUTH_URL: betterAuthUrl } as Env,
    {} as ExecutionContext
  );
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toContain("application/json");
  return (await res.json()) as ProtectedResourceMetadata;
}

describe("OAuth protected resource metadata (/.well-known/oauth-protected-resource/mcp)", () => {
  it("returns authorization_servers as an array containing the /api/auth issuer", async () => {
    const body = await readMetadata(
      `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
      ORIGIN
    );
    expect(Array.isArray(body.authorization_servers)).toBe(true);
    expect(body.authorization_servers).toEqual([`${ORIGIN}/api/auth`]);
    expect(body.resource).toBe(`${ORIGIN}/mcp`);
  });

  it("keeps the legacy authorization_server field pointing at the same issuer", async () => {
    const body = await readMetadata(
      `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
      ORIGIN
    );
    expect(body.authorization_server).toBe(`${ORIGIN}/api/auth`);
  });

  it("advertises the header bearer method and the per-tool scopes", async () => {
    const body = await readMetadata(
      `${ORIGIN}/.well-known/oauth-protected-resource/mcp`,
      ORIGIN
    );
    expect(body.bearer_methods_supported).toContain("header");
    expect(body.scopes_supported).toEqual([
      "mcp.read",
      "mcp.write",
      "mcp.admin",
    ]);
  });

  it("uses the request origin on local dev, like the rest of the OAuth metadata", async () => {
    const body = await readMetadata(
      "http://localhost:5173/.well-known/oauth-protected-resource/mcp",
      ORIGIN
    );
    expect(body.authorization_servers).toEqual([
      "http://localhost:5173/api/auth",
    ]);
    expect(body.authorization_server).toBe("http://localhost:5173/api/auth");
    expect(body.resource).toBe("http://localhost:5173/mcp");
  });
});

describe("Authorization server metadata and dynamic client registration", () => {
  it("advertises the same issuer and scopes as the protected resource", async () => {
    const res = await worker.fetch(
      new Request(`${ORIGIN}/.well-known/oauth-authorization-server`),
      { BETTER_AUTH_URL: ORIGIN } as Env,
      {} as ExecutionContext
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      issuer: string;
      scopes_supported?: string[];
    };
    expect(body.issuer).toBe(`${ORIGIN}/api/auth`);
    expect(body.scopes_supported).toEqual([
      "mcp.read",
      "mcp.write",
      "mcp.admin",
    ]);
  });

  it("rejects unknown scopes at dynamic client registration", async () => {
    const res = await worker.fetch(
      new Request(
        `${ORIGIN}/.well-known/oauth-authorization-server/register`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            client_name: "Test client",
            redirect_uris: ["http://localhost/callback"],
            scope: "mcp.read mcp.elevated",
          }),
        }
      ),
      {} as Env,
      {} as ExecutionContext
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as {
      error: string;
      error_description: string;
    };
    expect(body.error).toBe("invalid_scope");
    expect(body.error_description).toContain("mcp.elevated");
  });
});

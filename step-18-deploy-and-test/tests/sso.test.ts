import { describe, it, expect, vi } from "vitest";
import { createAuthConfig, ssoTrustedOrigins } from "../src/auth";
import { SIGN_IN_HTML, SELECT_ORG_HTML } from "../src/index";
import {
  LinkSsoProviderInput,
  findAdminOrganization,
  linkSsoProvider,
  renderLinkSsoForm,
  renderLinkSsoMessagePage,
  renderLinkSsoSuccessPage,
} from "../src/sso";

const BASE_URL = "https://learn-mcp-step-18.workers.dev";

function fakeDb(options: {
  providers?: Array<{ issuer: string }>;
  memberships?: Array<{ organizationId: string; name: string; role: string }>;
  fail?: boolean;
}) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  return {
    calls,
    db: {
      prepare(sql: string) {
        return {
          bind(...params: unknown[]) {
            return {
              async all<T>() {
                calls.push({ sql, params });
                if (options.fail) throw new Error("db down");
                if (/from\s+ssoProvider/i.test(sql)) {
                  return { results: (options.providers ?? []) as T[] };
                }
                if (/from\s+member/i.test(sql)) {
                  let rows = options.memberships ?? [];
                  if (params.length === 2) {
                    rows = rows.filter((r) => r.organizationId === params[1]);
                  }
                  return { results: rows as T[] };
                }
                return { results: [] as T[] };
              },
              async first<T>() {
                return null as T | null;
              },
            };
          },
        };
      },
    },
  };
}

describe("LinkSsoProviderInput", () => {
  it("accepts an OIDC provider with an HTTPS issuer and email domains", () => {
    const parsed = LinkSsoProviderInput.safeParse({
      providerId: "acme-oidc",
      issuer: "https://idp.acme.com",
      domain: "Acme.com,subsidiary.acme.com",
      clientId: "client-1",
      clientSecret: "secret-1",
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.domain).toBe("acme.com,subsidiary.acme.com");
  });

  it("rejects insecure issuers, bad domains, empty secrets and tenant identifiers", () => {
    const valid = {
      providerId: "acme-oidc",
      issuer: "https://idp.acme.com",
      domain: "acme.com",
      clientId: "client-1",
      clientSecret: "secret-1",
    };
    expect(LinkSsoProviderInput.safeParse({ ...valid, issuer: "http://idp.acme.com" }).success).toBe(false);
    expect(LinkSsoProviderInput.safeParse({ ...valid, domain: "https://acme.com/path" }).success).toBe(false);
    expect(LinkSsoProviderInput.safeParse({ ...valid, clientSecret: "" }).success).toBe(false);
    expect(LinkSsoProviderInput.safeParse({ ...valid, organizationId: "org-b" }).success).toBe(false);
    expect(LinkSsoProviderInput.safeParse({ ...valid, org_id: "org-b" }).success).toBe(false);
  });
});

describe("ssoTrustedOrigins", () => {
  it("trusts our base URL and each registered issuer origin", async () => {
    const { db } = fakeDb({
      providers: [
        { issuer: "https://idp.acme.com/tenant" },
        { issuer: "https://login.other.example.com" },
      ],
    });
    expect(await ssoTrustedOrigins(db as never, BASE_URL)).toEqual([
      BASE_URL,
      "https://idp.acme.com",
      "https://login.other.example.com",
    ]);
  });

  it("ignores invalid stored issuers and fails closed on a database error", async () => {
    const bad = fakeDb({ providers: [{ issuer: "not-a-url" }] });
    expect(await ssoTrustedOrigins(bad.db as never, BASE_URL)).toEqual([BASE_URL]);

    const down = fakeDb({ fail: true });
    expect(await ssoTrustedOrigins(down.db as never, BASE_URL)).toEqual([BASE_URL]);
  });
});

describe("auth configuration", () => {
  it("sets the SSO provisioning role to member and path-scopes trusted SSO origins (R-3)", async () => {
    const { db } = fakeDb({ providers: [{ issuer: "https://idp.acme.com" }] });
    const config = createAuthConfig(
      db as never,
      "secret-for-tests-only",
      BASE_URL
    ) as unknown as {
      trustedOrigins: (request?: Request) => Promise<string[]>;
      plugins: Array<{ id?: string; options?: Record<string, unknown> }>;
    };

    expect(typeof config.trustedOrigins).toBe("function");
    // No request / non-SSO request: only the server origin is trusted.
    expect(await config.trustedOrigins()).toEqual([BASE_URL]);
    expect(
      await config.trustedOrigins(new Request(`${BASE_URL}/api/auth/oauth2/consent`, { method: "POST" }))
    ).toEqual([BASE_URL]);
    // SSO routes trust the registered issuer origin.
    expect(
      await config.trustedOrigins(new Request(`${BASE_URL}/api/auth/sso/callback/acme`, { method: "GET" }))
    ).toContain("https://idp.acme.com");
    expect(
      await config.trustedOrigins(new Request(`${BASE_URL}/api/auth/sign-in/sso`, { method: "POST" }))
    ).toContain("https://idp.acme.com");

    const ssoPlugin = config.plugins.find((plugin) => plugin.id === "sso");
    expect(ssoPlugin?.options?.organizationProvisioning).toEqual({
      defaultRole: "member",
    });
  });
});

describe("findAdminOrganization", () => {
  it("uses the active organization when it is admin, and never trusts a member role", async () => {
    const { db, calls } = fakeDb({
      memberships: [
        { organizationId: "org-a", name: "Stockroom A", role: "admin" },
        { organizationId: "org-b", name: "Stockroom B", role: "member" },
      ],
    });
    expect(await findAdminOrganization(db as never, "user-1", "org-a")).toEqual({
      organizationId: "org-a",
      name: "Stockroom A",
      role: "admin",
    });
    expect(await findAdminOrganization(db as never, "user-1", "org-b")).toBeNull();
    expect(calls[0]!.params).toEqual(["user-1", "org-a"]);
  });

  it("requires exactly one admin membership when no organization is active", async () => {
    const one = fakeDb({
      memberships: [{ organizationId: "org-a", name: "Stockroom A", role: "admin" }],
    });
    expect(await findAdminOrganization(one.db as never, "user-1")).toEqual({
      organizationId: "org-a",
      name: "Stockroom A",
      role: "admin",
    });

    const two = fakeDb({
      memberships: [
        { organizationId: "org-a", name: "Stockroom A", role: "admin" },
        { organizationId: "org-c", name: "Stockroom C", role: "admin" },
      ],
    });
    expect(await findAdminOrganization(two.db as never, "user-1")).toBeNull();
  });
});

describe("linkSsoProvider", () => {
  it("registers the provider for the verified organization and returns the redirect URI", async () => {
    const registerSSOProvider = vi.fn(async (_input: unknown) => ({}));
    const auth = { api: { registerSSOProvider } };
    const result = await linkSsoProvider(
      auth,
      new Headers(),
      "org-a",
      {
        providerId: "acme-oidc",
        issuer: "https://idp.acme.com",
        domain: "acme.com",
        clientId: "client-1",
        clientSecret: "secret-1",
        scopes: "openid,email, profile",
      },
      BASE_URL + "/"
    );

    expect(registerSSOProvider).toHaveBeenCalledTimes(1);
    const call = registerSSOProvider.mock.calls[0]![0] as {
      body: Record<string, unknown>;
      headers: Headers;
    };
    expect(call.body).toMatchObject({
      providerId: "acme-oidc",
      issuer: "https://idp.acme.com",
      domain: "acme.com",
      organizationId: "org-a",
      oidcConfig: {
        clientId: "client-1",
        clientSecret: "secret-1",
        pkce: true,
        scopes: ["openid", "email", "profile"],
      },
    });
    expect(result).toEqual({
      providerId: "acme-oidc",
      redirectUri: `${BASE_URL}/api/auth/sso/callback/acme-oidc`,
    });
  });

  it("omits scopes when none are supplied so the plugin defaults apply", async () => {
    const registerSSOProvider = vi.fn(async (_input: unknown) => ({}));
    await linkSsoProvider(
      { api: { registerSSOProvider } },
      new Headers(),
      "org-a",
      {
        providerId: "acme-oidc",
        issuer: "https://idp.acme.com",
        domain: "acme.com",
        clientId: "client-1",
        clientSecret: "secret-1",
      },
      BASE_URL
    );
    const body = (registerSSOProvider.mock.calls[0]![0] as { body: Record<string, unknown> })
      .body as { oidcConfig: Record<string, unknown> };
    expect(body.oidcConfig.scopes).toBeUndefined();
  });
});

describe("SSO pages", () => {
  it("escapes every interpolated value in the form and result pages", () => {
    const form = renderLinkSsoForm({
      organizationName: "<script>alert(1)</script>",
      organizationId: 'org"a',
      signedInEmail: "a@example.com",
    });
    expect(form).not.toContain("<script>alert(1)</script>");
    expect(form).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(form).toContain("org&quot;a");

    const success = renderLinkSsoSuccessPage({
      providerId: "a&b",
      redirectUri: "https://example.com/callback?x=<y>",
      domain: "acme.com",
    });
    expect(success).not.toContain("?x=<y>");
    expect(success).toContain("?x=&lt;y&gt;");

    const message = renderLinkSsoMessagePage({
      title: "SSO",
      heading: "Oops",
      message: "<b>no</b>",
    });
    expect(message).toContain("&lt;b&gt;no&lt;/b&gt;");
  });

  it("offers SSO sign-in on the sign-in page and the admin link on the org page", () => {
    expect(SIGN_IN_HTML).toContain("/api/auth/sign-in/sso");
    expect(SIGN_IN_HTML).toContain("Sign in with company SSO");
    expect(SELECT_ORG_HTML).toContain("/link-sso-provider");
  });
});

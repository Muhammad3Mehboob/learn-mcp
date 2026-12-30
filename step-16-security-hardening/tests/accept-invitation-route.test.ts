import { describe, it, expect, vi } from "vitest";

// The accept page needs a signed-in browser session, which this route test
// mocks. The invitation preview/acceptance rules themselves are covered in
// organization.test.ts against the same adapter the route calls.

vi.mock("../src/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/auth")>();
  return {
    ...actual,
    createAuth: vi.fn(async () => ({
      api: { getSession: vi.fn(async () => null) },
      $context: Promise.resolve({}),
    })),
  };
});

import worker from "../src/index";

function env(): Env {
  return {} as Env;
}

function context(): ExecutionContext {
  return {} as ExecutionContext;
}

describe("/accept-invitation route", () => {
  it("refuses a visitor without a signed-in session with 401", async () => {
    const res = await worker.fetch(
      new Request("http://localhost/accept-invitation?id=inv-1"),
      env(),
      context()
    );
    expect(res.status).toBe(401);
    const html = await res.text();
    expect(html).toContain("Sign in required");
    expect(html).toContain("/sign-in");
  });

  it("advertises the accept and SSO link pages in the root metadata", async () => {
    const res = await worker.fetch(new Request("http://localhost/"), env(), context());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { endpoints: Record<string, string> };
    expect(body.endpoints["/accept-invitation"]).toContain("Accept a company invitation");
    expect(body.endpoints["/link-sso-provider"]).toContain("Link a company's OIDC provider");
  });

  it("requires a signed-in admin to open the SSO link page", async () => {
    const res = await worker.fetch(
      new Request("http://localhost/link-sso-provider"),
      env(),
      context()
    );
    expect(res.status).toBe(401);
    const html = await res.text();
    expect(html).toContain("Sign in required");
    expect(html).toContain("/sign-in");
  });
});

import { describe, expect, it } from "vitest";
import { companyObjectName, tenantObjectName, userObjectName } from "../src/tenant";
import type { TenantContext } from "../src/tenant";

describe("tenant Durable Object name helpers (Rule 2)", () => {
  it("companyObjectName produces the exact same name as the former inline construction", () => {
    const orgId = "org-abc-123";
    const inline = `org:${orgId}`; // former index.ts construction
    expect(companyObjectName(orgId)).toBe(inline);
    expect(companyObjectName(orgId)).toBe("org:org-abc-123");
  });

  it("userObjectName produces the exact same name as the former inline construction", () => {
    const orgId = "org-abc-123";
    const userId = "user-xyz-789";
    const inline = `org:${orgId}:user:${userId}`; // former index.ts construction
    expect(userObjectName(orgId, userId)).toBe(inline);
    expect(userObjectName(orgId, userId)).toBe("org:org-abc-123:user:user-xyz-789");
  });

  it("tenantObjectName produces the same user-scoped name for the same IDs", () => {
    const ctx: TenantContext = {
      orgId: "org-abc-123",
      userId: "user-xyz-789",
      role: "member",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    };
    expect(tenantObjectName(ctx)).toBe(userObjectName(ctx.orgId, ctx.userId));
    expect(tenantObjectName(ctx)).toBe("org:org-abc-123:user:user-xyz-789");
  });
});

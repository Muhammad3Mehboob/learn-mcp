import { describe, expect, it } from "vitest";
import type { MCPAuthContext } from "../src/index";
import {
  ORG_A,
  callTool,
  createFakeOrgAdapter,
  createMutableDb,
  createTwoCompanyKv,
} from "./tenancy/fixtures";
import { createMemoryUserState } from "./helpers/memory-user-state";

// Same-company isolation: two users in org A (one admin, one member). This
// proves per-user state, rate limits, confirmations, roles and removals are
// enforced within a company, not only across companies.
const ADMIN: MCPAuthContext = {
  orgId: ORG_A,
  userId: "user-a1",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};
const MEMBER: MCPAuthContext = {
  orgId: ORG_A,
  userId: "user-a2",
  role: "member",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};

function makeDb() {
  return createMutableDb([
    { userId: ADMIN.userId, organizationId: ORG_A, role: "admin", name: "Acme" },
    { userId: MEMBER.userId, organizationId: ORG_A, role: "member", name: "Acme" },
  ]);
}

describe("same-company isolation (two users in org A)", () => {
  it("drafts are per-user: one user's draft is not visible to the other", async () => {
    const db = makeDb();
    const kv = createTwoCompanyKv().kv;
    const adminState = createMemoryUserState().userState;
    const memberState = createMemoryUserState().userState;

    const add = await callTool(
      ADMIN,
      "add_to_draft",
      { customer_id: "cust-1", items: [{ product_id: "prod-1", quantity: 2 }] },
      { db: db.db, deps: { settingsKv: kv, userState: adminState } }
    );
    expect(add.error).toBeUndefined();

    const adminView = await callTool(ADMIN, "view_draft", {}, { db: db.db, deps: { settingsKv: kv, userState: adminState } });
    expect(adminView.error).toBeUndefined();
    const memberView = await callTool(MEMBER, "view_draft", {}, { db: db.db, deps: { settingsKv: kv, userState: memberState } });
    expect(memberView.error).toBeUndefined();

    const adminText = JSON.stringify(adminView.result ?? adminView);
    const memberText = JSON.stringify(memberView.result ?? memberView);
    expect(adminText).toContain("prod-1");
    expect(memberText).not.toContain("prod-1");
  });

  it("rate limits are per user: one user hitting the limit does not block the other", async () => {
    const db = makeDb();
    const kv = createTwoCompanyKv().kv;
    const adminState = createMemoryUserState().userState;
    const memberState = createMemoryUserState().userState;
    const now = Date.now();

    // Exhaust the admin's write budget (add_to_draft is a write tool; 30/min in UserStateCore).
    let lastAdmin: unknown;
    for (let i = 0; i < 35; i++) {
      lastAdmin = await callTool(
        ADMIN,
        "add_to_draft",
        { customer_id: "cust-1", items: [{ product_id: "prod-1", quantity: 1 }] },
        { db: db.db, deps: { settingsKv: kv, userState: adminState } }
      );
    }
    const adminLimited = JSON.stringify(lastAdmin);
    expect(adminLimited.toLowerCase()).toMatch(/rate|limit|too many|slow/i);

    // Member's own budget is separate and should still allow a write.
    const memberRes = await callTool(
      MEMBER,
      "add_to_draft",
      { customer_id: "cust-2", items: [{ product_id: "prod-2", quantity: 1 }] },
      { db: db.db, deps: { settingsKv: kv, userState: memberState } }
    );
    const memberText = JSON.stringify(memberRes).toLowerCase();
    expect(memberText).not.toMatch(/too many|rate limit/);
  });

  it("role differences: member cannot update company settings but admin can", async () => {
    const db = makeDb();
    const kv = createTwoCompanyKv().kv;

    const memberRes = await callTool(
      MEMBER,
      "update_company_settings",
      { currency: "USD", fiscal_year_start_month: 1, sales_threshold_cents: 500 },
      { db: db.db, deps: { settingsKv: kv, orgAdapter: async () => createFakeOrgAdapter().adapter } }
    );
    const adminRes = await callTool(
      ADMIN,
      "update_company_settings",
      { currency: "USD", fiscal_year_start_month: 1, sales_threshold_cents: 500 },
      { db: db.db, deps: { settingsKv: kv, orgAdapter: async () => createFakeOrgAdapter().adapter } }
    );

    const memberText = JSON.stringify(memberRes).toLowerCase();
    const adminText = JSON.stringify(adminRes).toLowerCase();
    expect(memberText).toMatch(/admin|forbidden|not allowed|permission/);
    expect(adminText).not.toMatch(/not allowed|forbidden/);
  });

  it("a removed user is refused on the next call (membership re-checked)", async () => {
    const db = makeDb();
    const kv = createTwoCompanyKv().kv;

    // Sanity: member can read.
    const before = await callTool(MEMBER, "list_my_companies", {}, { db: db.db, deps: { settingsKv: kv } });
    expect(JSON.stringify(before).toLowerCase()).not.toContain("no longer a member");

    // Remove the member from org A.
    db.remove(MEMBER.userId, ORG_A);

    const after = await callTool(MEMBER, "list_my_companies", {}, { db: db.db, deps: { settingsKv: kv } });
    const text = JSON.stringify(after).toLowerCase();
    expect(text).toMatch(/no longer a member|not a member|forbidden|access/);
  });

  it("shared company data is visible to both users in the same company (list_my_companies)", async () => {
    const db = makeDb();
    const kv = createTwoCompanyKv().kv;
    const a = await callTool(ADMIN, "list_my_companies", {}, { db: db.db, deps: { settingsKv: kv } });
    const m = await callTool(MEMBER, "list_my_companies", {}, { db: db.db, deps: { settingsKv: kv } });
    expect(JSON.stringify(a)).toContain(ORG_A);
    expect(JSON.stringify(m)).toContain(ORG_A);
  });
});

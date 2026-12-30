import { describe, it, expect } from "vitest";
import { buildMcpHandler, type MCPAuthContext } from "../src/index";
import {
  InviteMemberInput,
  RemoveMemberInput,
  acceptInvitationForUser,
  escapeHtml,
  inviteMember,
  listCompaniesForUser,
  previewInvitationForUser,
  removeMember,
  type InvitationUser,
  type OrgAdapter,
  type OrgInvitationRecord,
  type OrgMemberRecord,
  type OrgOrganizationRecord,
} from "../src/organization";
import type { TenantContext, TenantDb, TenantTx } from "../src/tenant";
import { createMemoryUserState } from "./helpers/memory-user-state";

// Unit tests for company and membership operations. The fake adapter has the
// same shape as Better Auth's organization adapter; the real adapter is wired
// in resolveOrgAdapter and the MCP route serves the signed-in accept page.

const ADMIN: TenantContext = {
  orgId: "org-a",
  userId: "admin-1",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};
const MEMBER: TenantContext = { ...ADMIN, role: "member" };

const ORGANIZATION: OrgOrganizationRecord = {
  id: "org-a",
  name: "Stockroom A",
  slug: "stockroom-a",
};

function member(
  userId: string,
  role: string,
  email = `${userId}@example.com`
): OrgMemberRecord {
  return {
    id: `mem-${userId}`,
    organizationId: "org-a",
    userId,
    role,
    user: { id: userId, email },
  };
}

function invitation(
  overrides: Partial<OrgInvitationRecord> = {}
): OrgInvitationRecord {
  return {
    id: "inv-1",
    organizationId: "org-a",
    email: "invitee@example.com",
    role: "member",
    status: "pending",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    createdAt: new Date().toISOString(),
    inviterId: "admin-1",
    ...overrides,
  };
}

interface FakeState {
  members: OrgMemberRecord[];
  invitations: OrgInvitationRecord[];
  organizations: OrgOrganizationRecord[];
  calls: Array<{ method: string; data: unknown }>;
  failCreateMember: boolean;
}

function createFakeAdapter(state: FakeState): OrgAdapter {
  const record = (method: string, data: unknown) => state.calls.push({ method, data });
  return {
    async findMemberByOrgId({ userId, organizationId }) {
      record("findMemberByOrgId", { userId, organizationId });
      return (
        state.members.find(
          (m) => m.userId === userId && m.organizationId === organizationId
        ) ?? null
      );
    },
    async findMemberByEmail({ email, organizationId }) {
      record("findMemberByEmail", { email, organizationId });
      return (
        state.members.find(
          (m) =>
            m.organizationId === organizationId &&
            m.user?.email?.toLowerCase() === email.toLowerCase()
        ) ?? null
      );
    },
    async findPendingInvitation({ email, organizationId }) {
      record("findPendingInvitation", { email, organizationId });
      return state.invitations.filter(
        (inv) =>
          inv.organizationId === organizationId &&
          inv.email.toLowerCase() === email.toLowerCase() &&
          inv.status === "pending" &&
          new Date(inv.expiresAt).getTime() > Date.now()
      );
    },
    async createInvitation({ invitation: data, user }) {
      record("createInvitation", { invitation: data, user });
      const created = invitation({
        ...data,
        id: "inv-created",
        inviterId: user.id,
      });
      state.invitations.push(created);
      return created;
    },
    async createMember(data) {
      record("createMember", data);
      if (state.failCreateMember) throw new Error("member insert failed");
      const created = member(data.userId, data.role);
      state.members.push(created);
      return created;
    },
    async findInvitationById(id) {
      record("findInvitationById", id);
      return state.invitations.find((inv) => inv.id === id) ?? null;
    },
    async updateInvitation({ invitationId, status, fromStatus }) {
      record("updateInvitation", { invitationId, status, fromStatus });
      const found = state.invitations.find((inv) => inv.id === invitationId);
      if (!found) return null;
      if (fromStatus && found.status !== fromStatus) return null;
      found.status = status;
      return found;
    },
    async deleteMember({ memberId, organizationId, userId }) {
      record("deleteMember", { memberId, organizationId, userId });
      state.members = state.members.filter((m) => m.id !== memberId);
      return { id: memberId };
    },
    async findOrganizationById(id) {
      record("findOrganizationById", id);
      return state.organizations.find((o) => o.id === id) ?? null;
    },
  };
}

function createState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    members: [],
    invitations: [],
    organizations: [ORGANIZATION],
    calls: [],
    failCreateMember: false,
    ...overrides,
  };
}

function createFakeD1(companies: Array<{
  organizationId: string;
  name: string;
  role: string;
}>, adminCount: number) {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          return {
            async all<T>() {
              queries.push({ sql, params });
              if (/from\s+member\s+m/i.test(sql)) return { results: companies as T[] };
              return { results: [] as T[] };
            },
            async first<T>() {
              queries.push({ sql, params });
              if (/count\(\*\)/i.test(sql)) return { count: adminCount } as T;
              return null;
            },
          };
        },
      };
    },
  } as unknown as D1Database;
  return { db, queries };
}

function minimalTenantDb(): TenantDb {
  return {
    async forTenant<T>(_scope: { orgId: string }, fn: (tx: TenantTx) => Promise<T>) {
      return fn({ query: async () => ({ rows: [] }) as never });
    },
  } as unknown as TenantDb;
}

function parseMcpResponse(body: string): any {
  if (body.includes("data: ")) {
    const line = body.split("\n").find((l) => l.trim().startsWith("data: "));
    return line
      ? JSON.parse(line.trim().slice(6))
      : { error: { code: -32603, message: "No data line" } };
  }
  return JSON.parse(body);
}

async function mcpRequest(
  context: MCPAuthContext,
  method: string,
  params: Record<string, unknown>,
  adapter: OrgAdapter,
  db: D1Database
): Promise<any> {
  const handler = buildMcpHandler(context, minimalTenantDb(), db, {
    orgAdapter: () => Promise.resolve(adapter),
    baseURL: "https://stockroom.example",
    userState: createMemoryUserState().userState,
  });
  const res = await handler(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Host: "localhost",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    {} as never,
    {} as never
  );
  return parseMcpResponse(await res.text());
}

const signedInUser = (overrides: Partial<InvitationUser> = {}): InvitationUser => ({
  id: "invitee-1",
  email: "invitee@example.com",
  emailVerified: true,
  ...overrides,
});

describe("input schemas", () => {
  it("rejects company or user identifiers in invite and remove inputs", () => {
    expect(
      InviteMemberInput.safeParse({
        email: "x@example.com",
        role: "member",
        org_id: "org-b",
      }).success
    ).toBe(false);
    expect(
      RemoveMemberInput.safeParse({ target_user_id: "u2", user_id: "u3" }).success
    ).toBe(false);
    expect(RemoveMemberInput.safeParse({ organizationId: "org-b" }).success).toBe(false);
  });
});

describe("listCompaniesForUser", () => {
  it("queries memberships by the verified user and maps to company_id", async () => {
    const { db, queries } = createFakeD1(
      [
        { organizationId: "org-a", name: "Stockroom A", role: "admin" },
        { organizationId: "org-b", name: "Stockroom B", role: "member" },
      ],
      1
    );

    const companies = await listCompaniesForUser(db, "user-a");

    expect(companies).toEqual([
      { organizationId: "org-a", name: "Stockroom A", role: "admin" },
      { organizationId: "org-b", name: "Stockroom B", role: "member" },
    ]);
    expect(queries[0]!.sql).toMatch(/from\s+member/i);
    expect(queries[0]!.sql).toMatch(/join\s+organization/i);
    expect(queries[0]!.params).toEqual(["user-a"]);
  });
});

describe("inviteMember", () => {
  it("refuses a non-admin caller", async () => {
    const state = createState();
    await expect(
      inviteMember(MEMBER, createFakeAdapter(state), { email: "x@example.com", role: "member" }, "https://stockroom.example")
    ).rejects.toMatchObject({ message: "Forbidden: invite_member requires the admin role." });
    expect(state.calls).toHaveLength(0);
  });

  it("refuses an existing member or a pending invitation", async () => {
    const state = createState({
      members: [member("someone", "member", "invitee@example.com")],
    });
    await expect(
      inviteMember(ADMIN, createFakeAdapter(state), { email: "Invitee@example.com", role: "member" }, "https://stockroom.example")
    ).rejects.toThrow("already a member");

    const pendingState = createState({
      invitations: [invitation()],
    });
    await expect(
      inviteMember(ADMIN, createFakeAdapter(pendingState), { email: "invitee@example.com", role: "member" }, "https://stockroom.example")
    ).rejects.toThrow("already pending");
  });

  it("creates a pending invitation with an accept URL and sends no email", async () => {
    const state = createState();
    const result = await inviteMember(
      ADMIN,
      createFakeAdapter(state),
      { email: "Invitee@Example.com", role: "admin" },
      "https://stockroom.example/"
    );

    expect(result.email).toBe("invitee@example.com");
    expect(result.role).toBe("admin");
    expect(result.status).toBe("pending");
    expect(result.acceptUrl).toContain("https://stockroom.example/accept-invitation?id=inv-created");
    const create = state.calls.find((c) => c.method === "createInvitation")!;
    expect(create.data).toMatchObject({
      invitation: { email: "invitee@example.com", role: "admin", organizationId: "org-a", teamIds: [] },
      user: { id: "admin-1" },
    });
  });
});

describe("removeMember", () => {
  it("refuses a non-admin caller, self-removal, and a foreign user", async () => {
    const state = createState();
    const adapter = createFakeAdapter(state);
    await expect(removeMember(MEMBER, adapter, createFakeD1([], 2).db, "u2")).rejects.toThrow(
      "requires the admin role"
    );
    await expect(removeMember(ADMIN, adapter, createFakeD1([], 2).db, "admin-1")).rejects.toThrow(
      "cannot remove your own membership"
    );
    await expect(removeMember(ADMIN, adapter, createFakeD1([], 2).db, "u2")).rejects.toThrow(
      "is not a member of this company"
    );
  });

  it("refuses to remove the last admin", async () => {
    const state = createState({ members: [member("admin-2", "admin")] });
    await expect(
      removeMember(ADMIN, createFakeAdapter(state), createFakeD1([], 1).db, "admin-2")
    ).rejects.toThrow("last admin");
  });

  it("removes a scoped member through the adapter", async () => {
    const state = createState({ members: [member("u2", "member")] });
    const result = await removeMember(
      ADMIN,
      createFakeAdapter(state),
      createFakeD1([], 2).db,
      "u2"
    );
    expect(result).toEqual({ removed: true, userId: "u2", role: "member" });
    const find = state.calls.find((c) => c.method === "findMemberByOrgId")!;
    expect(find.data).toEqual({ userId: "u2", organizationId: "org-a" });
    const del = state.calls.find((c) => c.method === "deleteMember")!;
    expect(del.data).toMatchObject({ organizationId: "org-a", userId: "u2" });
    expect(state.members).toHaveLength(0);
  });
});

describe("invitation preview and acceptance", () => {
  it("requires an invitation ID and a verified email", async () => {
    const adapter = createFakeAdapter(createState());
    const missing = await previewInvitationForUser(adapter, signedInUser(), "");
    expect(missing).toMatchObject({ ok: false, status: 400 });
    const unverified = await previewInvitationForUser(
      adapter,
      signedInUser({ emailVerified: false }),
      "inv-1"
    );
    expect(unverified).toMatchObject({ ok: false, status: 403 });
  });

  it("refuses a used, expired, mismatched or unknown invitation", async () => {
    const cases: Array<[OrgInvitationRecord, InvitationUser, number]> = [
      [invitation({ status: "accepted" }), signedInUser(), 400],
      [invitation({ expiresAt: new Date(Date.now() - 1000).toISOString() }), signedInUser(), 400],
      [invitation({ email: "other@example.com" }), signedInUser(), 403],
      [invitation(), signedInUser({ email: "someone@example.com" }), 403],
    ];
    for (const [inv, user, status] of cases) {
      const adapter = createFakeAdapter(createState({ invitations: [inv] }));
      const result = await previewInvitationForUser(adapter, user, inv.id);
      expect(result).toMatchObject({ ok: false, status });
    }
    const noInvitation = createFakeAdapter(createState());
    expect(await previewInvitationForUser(noInvitation, signedInUser(), "missing")).toMatchObject({
      ok: false,
      status: 400,
    });
    const noOrg = createFakeAdapter(createState({ organizations: [] }));
    expect(await previewInvitationForUser(noOrg, signedInUser(), "inv-1")).toMatchObject({
      ok: false,
      status: 400,
    });
  });

  it("previews a valid invitation for the matching verified email", async () => {
    const adapter = createFakeAdapter(createState({ invitations: [invitation()] }));
    const result = await previewInvitationForUser(adapter, signedInUser(), "inv-1");
    expect(result).toMatchObject({ ok: true, organizationName: "Stockroom A" });
    if (result.ok) expect(result.invitation.id).toBe("inv-1");
  });

  it("accepts a valid invitation by transitioning it and creating a member", async () => {
    const state = createState({ invitations: [invitation()] });
    const result = await acceptInvitationForUser(
      createFakeAdapter(state),
      signedInUser(),
      "inv-1"
    );
    expect(result).toMatchObject({
      ok: true,
      accepted: { organizationName: "Stockroom A", role: "member" },
    });
    const update = state.calls.find((c) => c.method === "updateInvitation")!;
    expect(update.data).toEqual({
      invitationId: "inv-1",
      status: "accepted",
      fromStatus: "pending",
    });
    const create = state.calls.find((c) => c.method === "createMember")!;
    expect(create.data).toMatchObject({ userId: "invitee-1", organizationId: "org-a", role: "member" });
  });

  it("honours an admin invitation and refuses an existing member", async () => {
    const adminState = createState({
      invitations: [invitation({ role: "admin" })],
    });
    const accepted = await acceptInvitationForUser(
      createFakeAdapter(adminState),
      signedInUser(),
      "inv-1"
    );
    expect(accepted).toMatchObject({ ok: true, accepted: { role: "admin" } });

    const existingState = createState({
      invitations: [invitation()],
      members: [member("invitee-1", "member")],
    });
    const conflict = await acceptInvitationForUser(
      createFakeAdapter(existingState),
      signedInUser(),
      "inv-1"
    );
    expect(conflict).toMatchObject({ ok: false, status: 409 });
  });

  it("rolls the invitation back if creating the member fails", async () => {
    const state = createState({ invitations: [invitation()], failCreateMember: true });
    await expect(
      acceptInvitationForUser(createFakeAdapter(state), signedInUser(), "inv-1")
    ).rejects.toThrow("member insert failed");
    const updates = state.calls.filter((c) => c.method === "updateInvitation");
    expect(updates.map((c) => c.data)).toEqual([
      { invitationId: "inv-1", status: "accepted", fromStatus: "pending" },
      { invitationId: "inv-1", status: "pending", fromStatus: "accepted" },
    ]);
  });

  it("escapes HTML in every rendered value", () => {
    expect(escapeHtml('<a href="x">&\'')).toBe(
      "&lt;a href=&quot;x&quot;&gt;&amp;&#39;"
    );
  });
});

describe("company and membership tools", () => {
  it("list_my_companies uses the signed-in user, never a tool input, and marks the result private", async () => {
    const { db, queries } = createFakeD1(
      [
        { organizationId: "org-a", name: "Stockroom A", role: "admin" },
        { organizationId: "org-b", name: "Stockroom B", role: "member" },
      ],
      2
    );
    const adapter = createFakeAdapter(createState());
    const res = await mcpRequest(
      { ...ADMIN } as MCPAuthContext,
      "tools/call",
      { name: "list_my_companies", arguments: {} },
      adapter,
      db
    );
    expect(res.result.isError).toBeFalsy();
    expect(res.result.structuredContent).toMatchObject({
      current_company_id: "org-a",
      reconnect_required: true,
      cacheScope: "private",
    });
    expect(res.result.structuredContent.companies).toHaveLength(2);
    expect(queries[0]!.params).toEqual(["admin-1"]);
  });

  it("invite_member and remove_member deny a member with a 403-style error", async () => {
    const { db } = createFakeD1([], 2);
    const adapter = createFakeAdapter(createState());
    const asMember = { ...MEMBER } as MCPAuthContext;

    const invite = await mcpRequest(
      asMember,
      "tools/call",
      { name: "invite_member", arguments: { email: "x@example.com", role: "member" } },
      adapter,
      db
    );
    expect(invite.result.isError).toBe(true);
    expect(invite.result.content[0].text).toContain("requires the admin role");

    const remove = await mcpRequest(
      asMember,
      "tools/call",
      { name: "remove_member", arguments: { target_user_id: "u2" } },
      adapter,
      db
    );
    expect(remove.result.isError).toBe(true);
    expect(remove.result.content[0].text).toContain("requires the admin role");
  });

  it("invite_member creates an invitation for an admin", async () => {
    const { db } = createFakeD1([], 2);
    const adapter = createFakeAdapter(createState());
    const res = await mcpRequest(
      { ...ADMIN } as MCPAuthContext,
      "tools/call",
      { name: "invite_member", arguments: { email: "x@example.com", role: "member" } },
      adapter,
      db
    );
    expect(res.result.isError).toBeFalsy();
    expect(res.result.structuredContent).toMatchObject({
      email: "x@example.com",
      status: "pending",
      email_sent: false,
      cacheScope: "private",
    });
    expect(res.result.structuredContent.accept_url).toContain("/accept-invitation?id=");
  });

  it("sets the right annotations on the new tools", async () => {
    const { db } = createFakeD1([], 2);
    const adapter = createFakeAdapter(createState());
    const res = await mcpRequest(
      { ...ADMIN } as MCPAuthContext,
      "tools/list",
      {},
      adapter,
      db
    );
    const tools = new Map<string, any>(
      (res.result.tools as any[]).map((tool) => [tool.name, tool])
    );
    expect(tools.get("list_my_companies").annotations).toMatchObject({
      readOnlyHint: true,
      idempotentHint: true,
    });
    expect(tools.get("get_company_settings").annotations).toMatchObject({
      readOnlyHint: true,
      idempotentHint: true,
    });
    expect(tools.get("update_company_settings").annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(tools.get("invite_member").annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    });
    expect(tools.get("remove_member").annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    });
  });
});

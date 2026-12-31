import type { Pool } from "pg";
import {
  buildMcpHandler,
  type MCPAuthContext,
} from "../../src/index";
import type { TenantContext } from "../../src/tenant";
import type { SettingsKv } from "../../src/settings";
import type { OrgAdapter } from "../../src/organization";
import type { EmbeddingEnvironment } from "../../src/embeddings";
import type { UserStateApi } from "../../src/user-state";
import { createMemoryUserState } from "../helpers/memory-user-state";

// Two companies used by every cross-tenant test. A is a normal shared-tier
// company; B is an enterprise company routed to HYPERDRIVE_ENTERPRISE. The test
// branch has one physical database, so the data-plane RLS checks below run there
// for both org IDs while the routing checks use a fake two-binding environment.

export const ORG_A = "org-xt-a";
export const ORG_B = "org-xt-b";
export const USER_A = "user-xt-a";

export const A_MARKERS = [
  ORG_A,
  "Tenant A",
  "TEN-A",
  "a@example.test",
  "City A",
  "cat-xt-a1",
  "cust-xt-a1",
  "prod-xt-a1",
  "order-xt-a1",
] as const;

export const B_MARKERS = [
  ORG_B,
  "Tenant B",
  "TEN-B",
  "b@example.test",
  "City B",
  "cat-xt-b1",
  "cust-xt-b1",
  "prod-xt-b1",
  "order-xt-b1",
] as const;

export const CONTEXT_A: MCPAuthContext = {
  orgId: ORG_A,
  userId: USER_A,
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};

export const CONTEXT_B: TenantContext = {
  orgId: ORG_B,
  userId: "user-xt-b",
  role: "admin",
  tier: "enterprise",
  databaseBinding: "HYPERDRIVE_ENTERPRISE",
};

export interface McpDepsForTests {
  settingsKv?: SettingsKv;
  orgAdapter?: () => Promise<OrgAdapter>;
  baseURL?: string;
  embedding?: EmbeddingEnvironment;
  userState?: UserStateApi;
}

export function parseMcpResponse(body: string): any {
  if (body.includes("data: ")) {
    const line = body.split("\n").find((l) => l.trim().startsWith("data: "));
    return line
      ? JSON.parse(line.trim().slice(6))
      : { error: { code: -32603, message: "No data line" } };
  }
  return JSON.parse(body);
}

export function serialized(value: unknown): string {
  return JSON.stringify(value ?? null);
}

export async function mcpRequest(
  context: MCPAuthContext,
  method: string,
  params: Record<string, unknown>,
  options: {
    pool?: Pool;
    db?: D1Database;
    deps?: McpDepsForTests;
  } = {}
): Promise<any> {
  // Tools that need Neon get the real connector pool. Tools that only use D1/KV
  // get a stub TenantDb so an accidental database call cannot reach any company.
  const dbSource = options.pool ?? {
    async forTenant<T>(_scope: { orgId: string }, fn: (tx: any) => Promise<T>) {
      return fn({
        query: async () => {
          throw new Error("unexpected Neon query in a non-database test");
        },
      });
    },
  };
  const handler = buildMcpHandler(
    context,
    dbSource as never,
    options.db as never,
    {
      ...(options.deps ?? {}),
      // Every write tool checks the per-user rate limit. Existing tests that do
      // not care about state get a fresh in-memory object per request.
      userState: options.deps?.userState ?? createMemoryUserState().userState,
    }
  );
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

export async function callTool(
  context: MCPAuthContext,
  name: string,
  args: Record<string, unknown>,
  options: {
    pool?: Pool;
    db?: D1Database;
    deps?: McpDepsForTests;
  } = {}
): Promise<any> {
  return mcpRequest(context, "tools/call", { name, arguments: args }, options);
}

// A D1 fake whose membership rows can change between requests. Queries are
// recorded so tests can prove which org ID was bound.
export function createMutableDb(initial: Array<{
  userId: string;
  organizationId: string;
  role: string;
  name?: string;
}>) {
  const members = new Map(
    initial.map((m) => [`${m.organizationId}:${m.userId}`, { ...m }])
  );
  const tenants = new Map<string, { tier: string; database_binding: string }>([
    [ORG_A, { tier: "shared", database_binding: "HYPERDRIVE" }],
    [ORG_B, { tier: "enterprise", database_binding: "HYPERDRIVE_ENTERPRISE" }],
  ]);
  const invites: Array<Record<string, unknown>> = [];
  const queries: Array<{ sql: string; params: unknown[] }> = [];

  function statement(sql: string, params: unknown[] = []) {
    return {
      async all<T>() {
        queries.push({ sql, params });
        if (/from\s+member/i.test(sql)) {
          const byUser = /where\s+m?\.?userId\s*=\s*\?/i.test(sql);
          const byOrg = /where\s+(?:m\.)?organizationId\s*=\s*\?/i.test(sql);
          const results = [...members.values()]
            .filter((m) => {
              if (byUser && params[0] && m.userId !== params[0]) return false;
              if (byOrg && params[0] && m.organizationId !== params[0]) return false;
              return true;
            })
            .map((m) => ({
              userId: m.userId,
              organizationId: m.organizationId,
              role: m.role,
              name: m.name ?? m.organizationId,
            })) as T[];
          return { results };
        }
        if (/from\s+organization/i.test(sql)) {
          const results = [...new Set([...members.values()].map((m) => m.organizationId))]
            .map((id) => ({
              id,
              name: members.values().next().value?.name ?? id,
            })) as T[];
          return { results };
        }
        if (/from\s+invitation/i.test(sql)) {
          return { results: invites as T[] };
        }
        return { results: [] as T[] };
      },
      async first<T>() {
        queries.push({ sql, params });
        if (/from\s+member/i.test(sql)) {
          const row = members.get(`${params[1]}:${params[0]}`);
          return (row ? { role: row.role } : null) as T | null;
        }
        if (/from\s+tenants/i.test(sql)) {
          const row = tenants.get(String(params[0]));
          return (row
            ? { tier: row.tier, database_binding: row.database_binding }
            : null) as T | null;
        }
        if (/from\s+organization/i.test(sql)) {
          return { name: String(params[0]) } as T;
        }
        return null;
      },
      async run() {
        queries.push({ sql, params });
        if (/insert\s+into\s+invitation/i.test(sql)) {
          invites.push({ organizationId: params[2], email: params[3] });
        }
        return {};
      },
    };
  }

  const db = {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          return statement(sql, params);
        },
      };
    },
  } as unknown as D1Database;

  return {
    db,
    queries,
    invites,
    setRole(userId: string, organizationId: string, role: string) {
      const key = `${organizationId}:${userId}`;
      const row = members.get(key);
      if (!row) throw new Error("missing membership");
      row.role = role;
    },
    remove(userId: string, organizationId: string) {
      members.delete(`${organizationId}:${userId}`);
    },
  };
}

// A KV fake that holds settings for both companies so tests can prove a call
// as A only ever touches A's key.
export function createTwoCompanyKv() {
  const store = new Map<string, string>([
    [
      `org:${ORG_A}:settings`,
      JSON.stringify({
        currency: "USD",
        fiscal_year_start_month: 1,
        sales_threshold_cents: 100,
      }),
    ],
    [
      `org:${ORG_B}:settings`,
      JSON.stringify({
        currency: "EUR",
        fiscal_year_start_month: 7,
        sales_threshold_cents: 999999,
      }),
    ],
    [`org:${ORG_B}:note:secret`, "B-only note"],
  ]);
  const reads: string[] = [];
  const deletes: string[] = [];
  const kv: SettingsKv = {
    async get(key) {
      reads.push(key);
      return store.get(key) ?? null;
    },
    async put(key, value) {
      store.set(key, value);
    },
    async delete(key) {
      deletes.push(key);
      store.delete(key);
    },
  };
  return { kv, store, reads, deletes };
}

// In-memory organization adapter scoped by organizationId. A row looked up for
// A can never satisfy a lookup for B, so a cross-company target simply looks
// missing, as it must in production.
export function createFakeOrgAdapter() {
  const members = new Map<string, { id: string; userId: string; organizationId: string; role: string }>();
  const invitations: Array<Record<string, any>> = [];
  const calls: Array<{ method: string; data: unknown }> = [];
  let nextId = 1;
  const adapter: OrgAdapter = {
    async findMemberByOrgId({ userId, organizationId }) {
      calls.push({ method: "findMemberByOrgId", data: { userId, organizationId } });
      return members.get(`${organizationId}:${userId}`) ?? null;
    },
    async findMemberByEmail({ email, organizationId }) {
      calls.push({ method: "findMemberByEmail", data: { email, organizationId } });
      return [...members.values()].find(
        (m) => m.organizationId === organizationId && m.userId === email
      ) ?? null;
    },
    async findPendingInvitation({ email, organizationId }) {
      calls.push({ method: "findPendingInvitation", data: { email, organizationId } });
      return invitations.filter(
        (i) => i.organizationId === organizationId && i.email === email && i.status === "pending"
      ) as never;
    },
    async createInvitation({ invitation, user }) {
      calls.push({ method: "createInvitation", data: { invitation, user } });
      const created = {
        ...invitation,
        id: `inv-${nextId++}`,
        status: "pending",
        inviterId: user.id,
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      };
      invitations.push(created);
      return created as never;
    },
    async createMember(data) {
      calls.push({ method: "createMember", data });
      const created = {
        id: `mem-${nextId++}`,
        userId: data.userId,
        organizationId: data.organizationId,
        role: data.role,
      };
      members.set(`${data.organizationId}:${data.userId}`, created);
      return created as never;
    },
    async findInvitationById(id) {
      calls.push({ method: "findInvitationById", data: id });
      return (invitations.find((i) => i.id === id) as never) ?? null;
    },
    async updateInvitation({ invitationId, status, fromStatus }) {
      calls.push({ method: "updateInvitation", data: { invitationId, status, fromStatus } });
      const found = invitations.find((i) => i.id === invitationId);
      if (!found || (fromStatus && found.status !== fromStatus)) return null;
      found.status = status;
      return found as never;
    },
    async deleteMember({ memberId, organizationId, userId }) {
      calls.push({ method: "deleteMember", data: { memberId, organizationId, userId } });
      for (const [key, value] of members) {
        if (value.id === memberId && value.organizationId === organizationId) members.delete(key);
      }
      return { id: memberId };
    },
    async findOrganizationById(id) {
      calls.push({ method: "findOrganizationById", data: id });
      return { id, name: id === ORG_A ? "Tenant A" : "Tenant B", slug: id } as never;
    },
  };
  return { adapter, members, invitations, calls };
}

export function assertNoCompanyB(value: unknown): void {
  const text = serialized(value);
  for (const marker of B_MARKERS) {
    if (text.includes(marker)) {
      throw new Error(`company B leaked into a result: ${marker}`);
    }
  }
}

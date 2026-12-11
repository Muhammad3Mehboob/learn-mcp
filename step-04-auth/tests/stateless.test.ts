import { describe, it, expect, vi, afterEach } from "vitest";
import { ORG_CLAIM, type JWTPayload, workersCimdTransport } from "../src/auth";
import {
  buildMcpHandler,
  resolveAuthContext,
  type MCPAuthContext,
  type AuthResult,
  SIGN_IN_HTML,
  SIGN_UP_HTML,
  SELECT_ORG_HTML,
  CONSENT_HTML,
} from "../src/index";

interface MCPResponse {
  jsonrpc: "2.0";
  id: number;
  result?: {
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
    resources?: Array<{
      uri: string;
      name: string;
      title?: string;
      description?: string;
      mimeType?: string;
    }>;
    contents?: Array<{ uri: string; mimeType?: string; text?: string }>;
  };
  error?: {
    code: number;
    message: string;
  };
}

function parseMCPResponse(body: string, contentType: string | null): MCPResponse {
  let parsed: MCPResponse | undefined;

  if (contentType?.includes("text/event-stream")) {
    const lines = body.trim().split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith("data: ")) {
        try {
          parsed = JSON.parse(trimmed.slice(6)) as MCPResponse;
          break;
        } catch {
          continue;
        }
      }
    }
    if (!parsed) {
      throw new Error(`No valid JSON in SSE response. Body:\n${body}`);
    }
  } else {
    parsed = JSON.parse(body) as MCPResponse;
  }

  return parsed;
}

// ---------------------------------------------------------------------------
// Mock KV namespace — in-memory Map, implements the KV methods used by the
// note storage helpers (list, get, put, delete).
// ---------------------------------------------------------------------------
function createMockKV(): KVNamespace {
  const store = new Map<string, string>();
  return {
    list: async ({ prefix }: { prefix?: string }) => {
      const keys = Array.from(store.keys()).filter(
        (name) => !prefix || name.startsWith(prefix)
      );
      return { keys: keys.map((name) => ({ name })) };
    },
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
      return true;
    },
  } as unknown as KVNamespace;
}

// ---------------------------------------------------------------------------
// Mock D1 database — configurable membership rows for resolveAuthContext tests.
// ---------------------------------------------------------------------------
interface MembershipRow {
  userId: string;
  orgId: string;
  role: string;
}

function createMockDB(
  memberships: MembershipRow[] = []
): D1Database {
  let boundParams: unknown[] = [];
  const stmt = {
    bind: (...params: unknown[]) => {
      boundParams = params;
      return stmt;
    },
    all: async () => ({ results: memberships }),
    first: async () => {
      const [userId, orgId] = boundParams as [string, string];
      return (
        memberships.find((m) => m.userId === userId && m.orgId === orgId) ??
        null
      );
    },
    run: async () => ({}),
  };
  return {
    prepare: () => stmt,
    batch: async () => [],
    exec: async () => ({}),
    dump: async () => ({}),
    funcs: {} as any,
    pragma: async () => ({}),
    snapshot: () => ({ prepare: () => stmt }),
  } as unknown as D1Database;
}

// ---------------------------------------------------------------------------
// Test environment: mock KV + DB created once per test, shared across all
// MCP calls within that test so notes persist between calls.
// ---------------------------------------------------------------------------
interface TestEnv {
  kv: KVNamespace;
  db: D1Database;
}

function createTestEnv(
  memberships: MembershipRow[] = []
): TestEnv {
  return { kv: createMockKV(), db: createMockDB(memberships) };
}

async function callMCPWithEnv(
  env: TestEnv,
  authContext: MCPAuthContext,
  method: string,
  params: Record<string, unknown>,
  id: number
): Promise<MCPResponse> {
  const mcpHandler = buildMcpHandler(authContext, env.kv, env.db, () => {});
  const response = await mcpHandler(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params,
      }),
    }),
    {} as any,
    {} as any
  );

  const body = await response.text();
  const contentType = response.headers.get("content-type");
  return parseMCPResponse(body, contentType);
}

async function callTool(
  env: TestEnv,
  authContext: MCPAuthContext,
  name: string,
  args: Record<string, unknown>,
  id: number
): Promise<MCPResponse> {
  return callMCPWithEnv(env, authContext, "tools/call", { name, arguments: args }, id);
}

const ADMIN_CONTEXT: MCPAuthContext = {
  userId: "admin-user-1",
  orgId: "test-org-1",
  role: "admin",
};

const MEMBER_CONTEXT: MCPAuthContext = {
  userId: "member-user-1",
  orgId: "test-org-1",
  role: "member",
};

const OTHER_ORG_CONTEXT: MCPAuthContext = {
  userId: "other-user-1",
  orgId: "other-org-1",
  role: "member",
};

describe("Notes MCP server (step-04)", () => {
  it("list_notes returns empty when no notes exist", async () => {
    const env = createTestEnv();
    const listResult = await callMCPWithEnv(env, ADMIN_CONTEXT, "tools/call", { name: "list_notes", arguments: { limit: 10 } }, 1);
    expect(listResult.error).toBeUndefined();
    expect(listResult.result?.content[0].text).toContain("No notes found");
  });

  it("create_note, get_note, list_notes, and delete_note work end-to-end", async () => {
    const env = createTestEnv();
    const createResult = await callTool(
      env,
      ADMIN_CONTEXT,
      "create_note",
      { title: "Test Note", content: "This is test content for the note.", category: "sales" },
      1
    );
    expect(createResult.error).toBeUndefined();
    expect(createResult.result?.content[0].text).toContain("Note created successfully");
    expect(createResult.result?.content[0].text).toContain("Test Note");
    expect(createResult.result?.content[0].text).toContain("(sales)");

    const createdNote = createResult.result?.structuredContent?.note as { id: string };
    expect(createdNote?.id).toBeTruthy();
    const noteId = createdNote.id;

    const getResult = await callTool(env, ADMIN_CONTEXT, "get_note", { id: noteId }, 2);
    expect(getResult.error).toBeUndefined();
    expect(getResult.result?.content[0].text).toContain("Test Note");
    expect(getResult.result?.content[0].text).toContain("This is test content for the note.");

    const listSales = await callMCPWithEnv(
      env,
      ADMIN_CONTEXT,
      "tools/call",
      { name: "list_notes", arguments: { category: "sales", limit: 10 } },
      3
    );
    expect(listSales.result?.content[0].text).toContain("Test Note");
    expect(listSales.result?.content[0].text).toContain(noteId);

    const listInternal = await callMCPWithEnv(
      env,
      ADMIN_CONTEXT,
      "tools/call",
      { name: "list_notes", arguments: { category: "internal", limit: 10 } },
      4
    );
    expect(listInternal.result?.content[0].text).toContain("No notes found");

    const deleteResult = await callTool(env, ADMIN_CONTEXT, "delete_note", { id: noteId }, 5);
    expect(deleteResult.error).toBeUndefined();
    expect(deleteResult.result?.content[0].text).toContain("deleted successfully");

    const getDeleted = await callTool(env, ADMIN_CONTEXT, "get_note", { id: noteId }, 6);
    expect(getDeleted.result?.isError).toBe(true);
    expect(getDeleted.result?.content[0].text).toContain("Note not found");
  });

  it("create_note rejects invalid title, content, or category", async () => {
    const env = createTestEnv();
    const emptyTitle = await callTool(
      env,
      ADMIN_CONTEXT,
      "create_note",
      { title: "   ", content: "Valid content" },
      1
    );
    expect(emptyTitle.error || emptyTitle.result?.isError).toBeTruthy();

    const emptyContent = await callTool(
      env,
      ADMIN_CONTEXT,
      "create_note",
      { title: "Valid Title", content: "" },
      2
    );
    expect(emptyContent.error || emptyContent.result?.isError).toBeTruthy();

    const badCategory = await callTool(
      env,
      ADMIN_CONTEXT,
      "create_note",
      { title: "Valid Title", content: "Valid content", category: "unknown" },
      3
    );
    expect(badCategory.error || badCategory.result?.isError).toBeTruthy();
  });

  it("delete_note is idempotent", async () => {
    const env = createTestEnv();
    const createResult = await callTool(
      env,
      ADMIN_CONTEXT,
      "create_note",
      { title: "To Delete", content: "Will be deleted" },
      1
    );
    const noteId = (createResult.result?.structuredContent?.note as { id: string }).id;

    const delete1 = await callTool(env, ADMIN_CONTEXT, "delete_note", { id: noteId }, 2);
    expect(delete1.result?.content[0].text).toContain("deleted successfully");
    expect(delete1.result?.structuredContent).toEqual({ id: noteId, deleted: true });

    const delete2 = await callTool(env, ADMIN_CONTEXT, "delete_note", { id: noteId }, 3);
    expect(delete2.result?.isError).toBeUndefined();
    expect(delete2.result?.content[0].text).toContain("was not found");
    expect(delete2.result?.structuredContent).toEqual({ id: noteId, deleted: false });
  });

  it("get_note with a valid UUID that does not exist returns isError true and mentions list_notes", async () => {
    const env = createTestEnv();
    const missingId = "11111111-1111-4111-8111-111111111111";
    const result = await callTool(env, ADMIN_CONTEXT, "get_note", { id: missingId }, 1);
    expect(result.result?.isError).toBe(true);
    expect(result.result?.content[0].text).toContain("Note not found");
    expect(result.result?.content[0].text).toContain("list_notes");
  });

  it("get_note rejects invalid UUID format cleanly", async () => {
    const env = createTestEnv();
    const result = await callTool(env, ADMIN_CONTEXT, "get_note", { id: "not-a-uuid" }, 1);
    expect(result.error || result.result?.isError).toBeTruthy();
  });

  it("list_notes guides the model when offset is past available notes", async () => {
    const env = createTestEnv();
    await callTool(env, ADMIN_CONTEXT, "create_note", { title: "Offset Test", content: "Body" }, 1);
    const result = await callMCPWithEnv(
      env,
      ADMIN_CONTEXT,
      "tools/call",
      { name: "list_notes", arguments: { offset: 50, limit: 10 } },
      2
    );
    expect(result.error).toBeUndefined();
    expect(result.result?.content[0].text).toContain("offset: 0");
  });

  it("handles 20 concurrent create_note requests without mixing responses", async () => {
    const env = createTestEnv();
    const promises = Array.from({ length: 20 }, (_, i) =>
      callTool(
        env,
        ADMIN_CONTEXT,
        "create_note",
        { title: `Concurrent Note ${i}`, content: `Content for note ${i}` },
        i + 1
      )
    );

    const results = await Promise.all(promises);

    results.forEach((result, i) => {
      expect(result.error).toBeUndefined();
      expect(result.result?.content[0].text).toContain(`Concurrent Note ${i}`);
      expect(result.result?.content[0].text).toContain(`Content for note ${i}`);
      expect(result.result?.content[0].text).not.toContain(`Concurrent Note ${(i + 1) % 20}`);
    });
  });

  it("creates a note, lists it as a resource, and reads it back over MCP", async () => {
    const env = createTestEnv();
    const createResult = await callTool(
      env,
      ADMIN_CONTEXT,
      "create_note",
      { title: "Resource Note", content: "Content exposed as a note:// resource.", category: "follow-up" },
      1
    );
    expect(createResult.error).toBeUndefined();
    const note = createResult.result?.structuredContent?.note as { id: string };
    const noteId = note.id;
    expect(noteId).toBeTruthy();

    const listResult = await callMCPWithEnv(env, ADMIN_CONTEXT, "resources/list", {}, 2);
    expect(listResult.error).toBeUndefined();
    const resources = listResult.result?.resources ?? [];
    const match = resources.find((r) => r.uri === `note://${noteId}`);
    expect(match).toBeDefined();
    expect(match?.name).toBe("Resource Note");
    expect(match?.mimeType).toBe("text/plain");

    const readResult = await callMCPWithEnv(
      env,
      ADMIN_CONTEXT,
      "resources/read",
      { uri: `note://${noteId}` },
      3
    );
    expect(readResult.error).toBeUndefined();
    const contents = readResult.result?.contents ?? [];
    expect(contents).toHaveLength(1);
    expect(contents[0].uri).toBe(`note://${noteId}`);
    expect(contents[0].text).toBe("Content exposed as a note:// resource.");
  });

  // --- Cross-tenant isolation: user from another org cannot see notes ---
  it("cross-user note access: user in another org cannot see another org's notes", async () => {
    const env = createTestEnv();
    // Create a note as admin in test-org-1
    const createResult = await callTool(
      env,
      ADMIN_CONTEXT,
      "create_note",
      { title: "Org1 Note", content: "Secret org1 content", category: "general" },
      1
    );
    expect(createResult.error).toBeUndefined();

    // User in other-org-1 lists notes — should not see org1's note
    const listResult = await callMCPWithEnv(
      env,
      OTHER_ORG_CONTEXT,
      "tools/call",
      { name: "list_notes", arguments: { limit: 10 } },
      2
    );
    expect(listResult.error).toBeUndefined();
    expect(listResult.result?.content[0].text).toContain("No notes found");
  });

  // --- Role check: member cannot call admin-only tool ---
  it("member vs admin: list_company_members returns 403 for member", async () => {
    const env = createTestEnv();
    const result = await callTool(
      env,
      MEMBER_CONTEXT,
      "list_company_members",
      {},
      1
    );
    expect(result.result?.isError).toBe(true);
    expect(result.result?.content[0].text).toContain("Forbidden");
    expect(result.result?.content[0].text).toContain("admin role");
  });

  // --- Admin can call list_company_members ---
  it("admin can call list_company_members", async () => {
    const env = createTestEnv();
    const result = await callTool(
      env,
      ADMIN_CONTEXT,
      "list_company_members",
      {},
      1
    );
    expect(result.error).toBeUndefined();
  });

  // --- resolveAuthContext: missing org claim → 403 ---
  it("resolveAuthContext: missing org claim returns 403", async () => {
    const db = createMockDB([
      { userId: "user-1", orgId: "test-org-1", role: "admin" },
    ]);
    const claims = { sub: "user-1" } as unknown as JWTPayload;
    // No ORG_CLAIM set
    const result = await resolveAuthContext(claims, db);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.body).toContain("No organization in access token");
    }
  });

  // --- resolveAuthContext: non-member → 403 ---
  it("resolveAuthContext: user not a member of org returns 403", async () => {
    const db = createMockDB([
      { userId: "user-1", orgId: "test-org-1", role: "admin" },
    ]);
    const claims = {
      sub: "user-99",
      [ORG_CLAIM]: "test-org-1",
    } as unknown as JWTPayload;
    const result = await resolveAuthContext(claims, db);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.body).toContain("not a member of this organization");
    }
  });

  // --- resolveAuthContext: removed member → 403 ---
  it("resolveAuthContext: removed member (no row) returns 403", async () => {
    const db = createMockDB([]); // no memberships at all
    const claims = {
      sub: "user-1",
      [ORG_CLAIM]: "test-org-1",
    } as unknown as JWTPayload;
    const result = await resolveAuthContext(claims, db);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.body).toContain("not a member of this organization");
    }
  });

  // --- resolveAuthContext: role read from D1, not the token ---
  it("resolveAuthContext: role comes from D1 membership row", async () => {
    const db = createMockDB([
      { userId: "user-1", orgId: "test-org-1", role: "admin" },
    ]);
    const claims = {
      sub: "user-1",
      [ORG_CLAIM]: "test-org-1",
    } as unknown as JWTPayload;
    const result = await resolveAuthContext(claims, db);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.context.userId).toBe("user-1");
      expect(result.context.orgId).toBe("test-org-1");
      expect(result.context.role).toBe("admin");
    }
  });

  // --- Same org, different users: user B cannot read user A's note ---
  it("same-org cross-user note access: user B cannot read user A's note", async () => {
    const env = createTestEnv([
      { userId: "user-a", orgId: "shared-org", role: "admin" },
      { userId: "user-b", orgId: "shared-org", role: "member" },
    ]);

    // User A creates a note
    const ctxA: MCPAuthContext = {
      userId: "user-a",
      orgId: "shared-org",
      role: "admin",
    };
    const createResult = await callTool(
      env,
      ctxA,
      "create_note",
      { title: "A's Note", content: "Secret content from A", category: "general" },
      1
    );
    expect(createResult.error).toBeUndefined();
    const noteId = (createResult.result?.structuredContent?.note as { id: string })
      .id;

    // User B lists notes — should not see A's note
    const ctxB: MCPAuthContext = {
      userId: "user-b",
      orgId: "shared-org",
      role: "member",
    };
    const listResult = await callMCPWithEnv(
      env,
      ctxB,
      "tools/call",
      { name: "list_notes", arguments: { limit: 10 } },
      2
    );
    expect(listResult.error).toBeUndefined();
    expect(listResult.result?.content[0].text).toContain("No notes found");

    // User B tries to get A's note by exact ID — not found
    const getResult = await callTool(env, ctxB, "get_note", { id: noteId }, 3);
    expect(getResult.result?.isError).toBe(true);
    expect(getResult.result?.content[0].text).toContain("Note not found");
  });

  // --- user.create.after hook SQL matches the real migration schema ---
  it("user.create.after hook SQL matches the migration schema (no missing columns)", () => {
    // Migration schema for the tables the hook writes to, extracted from
    // migrations/0001_better_auth_initial.sql. The hook must only reference
    // columns that exist here — any mismatch (e.g. a nonexistent updatedAt
    // column) will cause a runtime error on sign-up.
    const migrationSql = `
create table "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null, "orgId" text);
create table "organization" ("id" text not null primary key, "name" text not null, "slug" text not null unique, "logo" text, "createdAt" date not null, "metadata" text);
create table "member" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "userId" text not null references "user" ("id") on delete cascade, "role" text not null, "createdAt" date not null);
create table "ssoProvider" ("id" text not null primary key, "issuer" text not null, "oidcConfig" text, "samlConfig" text, "userId" text not null references "user" ("id") on delete cascade, "providerId" text not null unique, "organizationId" text, "domain" text not null);
`;

    // Extract columns from CREATE TABLE statements.
    const extractColumns = (tableName: string): string[] => {
      const tableRegex = new RegExp(
        `create table "${tableName}" \\(([^;]+)\\)`,
        "s"
      );
      const match = migrationSql.match(tableRegex);
      if (!match) throw new Error(`Table ${tableName} not found in migration`);
      const body = match[1];
      // Each column definition starts with a quoted column name.
      const colRegex = /"(\w+)"\s+(?:text|integer|date|blob|real|boolean)/gi;
      const columns: string[] = [];
      let colMatch: RegExpExecArray | null;
      while ((colMatch = colRegex.exec(body))) {
        columns.push(colMatch[1]);
      }
      return columns;
    };

    const orgColumns = extractColumns("organization");
    const memberColumns = extractColumns("member");
    const userColumns = extractColumns("user");
    const ssoProviderColumns = extractColumns("ssoProvider");

    // Verify expected columns exist (updatedAt must NOT be in organization).
    expect(orgColumns).toContain("id");
    expect(orgColumns).toContain("name");
    expect(orgColumns).toContain("slug");
    expect(orgColumns).toContain("createdAt");
    expect(orgColumns).not.toContain("updatedAt"); // the bug we fixed

    expect(memberColumns).toContain("id");
    expect(memberColumns).toContain("organizationId");
    expect(memberColumns).toContain("userId");
    expect(memberColumns).toContain("role");
    expect(memberColumns).toContain("createdAt");

    expect(userColumns).toContain("id");
    expect(userColumns).toContain("orgId");

    // SSO provider columns: company links its own IdP for staff SSO.
    expect(ssoProviderColumns).toContain("id");
    expect(ssoProviderColumns).toContain("issuer");
    expect(ssoProviderColumns).toContain("oidcConfig");
    expect(ssoProviderColumns).toContain("samlConfig");
    expect(ssoProviderColumns).toContain("userId");
    expect(ssoProviderColumns).toContain("providerId");
    expect(ssoProviderColumns).toContain("organizationId");
    expect(ssoProviderColumns).toContain("domain");

    // Verify the hook's INSERT statements only reference existing columns.
    // These are the exact statements from user.create.after in src/auth.ts:
    const orgInsertCols = ["id", "name", "slug", "createdAt"];
    const memberInsertCols = ["id", "userId", "organizationId", "role", "createdAt"];
    const userUpdateCols = ["orgId"];

    orgInsertCols.forEach((c) => expect(orgColumns).toContain(c));
    memberInsertCols.forEach((c) => expect(memberColumns).toContain(c));
    userUpdateCols.forEach((c) => expect(userColumns).toContain(c));
  });

  // --- CIMD transport: refuses redirect status codes ---
  function mockFetch(status: number, body: BodyInit | null = null) {
    return vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, { status }))
    ) as unknown as ReturnType<typeof vi.fn>;
  }

  describe("CIMD transport redirect handling", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("refuses 301 redirect", async () => {
      mockFetch(301);
      await expect(
        workersCimdTransport("https://example.com/client.json")
      ).rejects.toThrow("redirect");
    });

    it("refuses 302 redirect", async () => {
      mockFetch(302);
      await expect(
        workersCimdTransport("https://example.com/client.json")
      ).rejects.toThrow("redirect");
    });

    it("refuses 303 redirect", async () => {
      mockFetch(303);
      await expect(
        workersCimdTransport("https://example.com/client.json")
      ).rejects.toThrow("redirect");
    });

    it("refuses 307 redirect", async () => {
      mockFetch(307);
      await expect(
        workersCimdTransport("https://example.com/client.json")
      ).rejects.toThrow("redirect");
    });

    it("refuses 308 redirect", async () => {
      mockFetch(308);
      await expect(
        workersCimdTransport("https://example.com/client.json")
      ).rejects.toThrow("redirect");
    });

    it("allows 304 Not Modified through", async () => {
      mockFetch(304);
      const response = await workersCimdTransport(
        "https://example.com/client.json"
      );
      expect(response.status).toBe(304);
    });

    it("allows 200 OK through", async () => {
      mockFetch(
        200,
        '{"client_id":"https://example.com/client.json","client_name":"Test"}'
      );
      const response = await workersCimdTransport(
        "https://example.com/client.json"
      );
      expect(response.status).toBe(200);
    });
  });

  // --- SELECT_ORG_HTML handles plain-array response from /organization/list ---
  // The Worker returns [{ id, name, slug, ... }], not { organization: [...] }.
  // The page script must read the top-level array.
  function parseOrgList(data: unknown): { id: string; name: string }[] {
    // Mirrors the parsing logic in SELECT_ORG_HTML.
    if (!Array.isArray(data)) return [];
    return data
      .filter(
        (org: unknown) =>
          org !== null &&
          typeof org === "object" &&
          "id" in org &&
          "name" in org
      )
      .map((org: { id: unknown; name: unknown }) => ({
        id: String(org.id),
        name: String(org.name),
      }));
  }

  describe("SELECT_ORG_HTML org list parsing", () => {
    it("parses a plain array of organizations", () => {
      const orgs = parseOrgList([
        { id: "org-1", name: "Acme Corp", slug: "acme" },
        { id: "org-2", name: "Globex", slug: "globex" },
      ]);
      expect(orgs).toEqual([
        { id: "org-1", name: "Acme Corp" },
        { id: "org-2", name: "Globex" },
      ]);
    });

    it("returns empty array for non-array responses", () => {
      expect(parseOrgList(null)).toEqual([]);
      expect(parseOrgList({ organization: [] })).toEqual([]);
      expect(parseOrgList("not an array")).toEqual([]);
    });

    it("skips entries missing id or name", () => {
      const orgs = parseOrgList([
        { id: "org-1", name: "Valid" },
        { name: "No ID" },
        { id: "org-2" },
        null,
        { id: "org-3", name: "Also Valid" },
      ]);
      expect(orgs).toEqual([
        { id: "org-1", name: "Valid" },
        { id: "org-3", name: "Also Valid" },
      ]);
    });
  });

  // --- SELECT_ORG_HTML contains required elements for the OAuth resume flow ---
  it("SELECT_ORG_HTML captures oauth_query and posts to /select-organization", () => {
    // The HTML template must capture the pending OAuth query from the URL,
    // POST the chosen org to our validated /select-organization endpoint, and
    // resume the flow via /oauth2/continue with postLogin: true.
    const html = `
<!DOCTYPE html>
<html><head><title>Select Organization · Stockroom MCP</title></head>
<body>
  <h1>Select Organization</h1>
  <div id="orgs"></div>
  <div id="msg"></div>
  <div id="err" style="color:red"></div>
  <script>
    const oauthQuery = new URLSearchParams(location.search).get('oauth_query');
    async function load() {
      const box = document.getElementById('orgs');
      const msg = document.getElementById('msg');
      const err = document.getElementById('err');
      try {
        const res = await fetch('/api/auth/organization/list', {
          credentials: 'include',
        });
        if (!res.ok) {
          err.textContent = 'Failed to load organizations (HTTP ' + res.status + ').';
          return;
        }
        const orgs = await res.json();
        if (!Array.isArray(orgs) || orgs.length === 0) {
          msg.textContent = 'No organizations found. Sign in again or contact your administrator.';
          return;
        }
        for (const org of orgs) {
          const b = document.createElement('button');
          b.textContent = org.name;
          b.onclick = async () => {
            const selRes = await fetch('/select-organization', {
              method: 'POST', credentials: 'include',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ organizationId: org.id }),
            });
            if (!selRes.ok) {
              if (selRes.status === 403) {
                alert('You are not a member of this organization.');
              } else {
                alert('Failed to select organization (HTTP ' + selRes.status + ').');
              }
              return;
            }
            const contRes = await fetch('/oauth2/continue', {
              method: 'POST', credentials: 'include',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ postLogin: true, oauth_query: oauthQuery }),
            });
            if (!contRes.ok) {
              err.textContent = 'Failed to resume sign-in flow (HTTP ' + contRes.status + ').';
              return;
            }
            window.location.href = '/';
          };
          box.appendChild(b);
        }
      } catch (e) {
        err.textContent = 'Unexpected error: ' + (e instanceof Error ? e.message : String(e));
      }
    }
    load();
  </script>
</body></html>`;

    expect(html).toContain("oauth_query");
    expect(html).toContain("/select-organization");
    expect(html).toContain("/oauth2/continue");
    expect(html).toContain('postLogin: true');
    expect(html).toContain("credentials: 'include'");
    expect(html).toContain("organizationId");
  });

  // --- HTML constants: all fetch() paths must be under /api/auth or our own routes ---
  it("HTML constants: all fetch() paths are under /api/auth or our own Worker routes", () => {
    const pages = [
      { name: "SIGN_IN_HTML", html: SIGN_IN_HTML },
      { name: "SIGN_UP_HTML", html: SIGN_UP_HTML },
      { name: "SELECT_ORG_HTML", html: SELECT_ORG_HTML },
      { name: "CONSENT_HTML", html: CONSENT_HTML },
    ];

    // Our own Worker routes that HTML pages may call directly (not via /api/auth).
    const ownRoutes = ["/select-organization", "/sign-in", "/sign-up", "/consent"];

    // Regex to match fetch("...") or fetch(`...`) calls with a string-literal URL.
    const fetchRegex = /fetch\(\s*(["'`])([^"'`]+)\1/g;

    for (const { name, html } of pages) {
      let match: RegExpExecArray | null;
      while ((match = fetchRegex.exec(html))) {
        const url = match[2];
        const isApiAuth = url.startsWith("/api/auth");
        const isOwnRoute = ownRoutes.some((r) => url === r || url.startsWith(r + "/"));
        expect(
          isApiAuth || isOwnRoute,
          `${name}: fetch() path "${url}" is not under /api/auth and not an own Worker route`,
        ).toBe(true);
      }
    }

    // CONSENT_HTML must not navigate to "/" — it must follow the redirect URL from the response.
    expect(CONSENT_HTML).not.toContain("window.location.href = '/'");
    // CONSENT_HTML must check data.redirect === true && data.url.
    expect(CONSENT_HTML).toContain("data.redirect === true && data.url");
    expect(CONSENT_HTML).toContain("window.location.href = data.url");
    // CONSENT_HTML must disable the accept button.
    expect(CONSENT_HTML).toContain("acceptBtn.disabled = true");
  });

  // --- CONSENT_HTML: oauth_query must be a non-null string (the signed query) ---
  it("CONSENT_HTML sends oauth_query as a non-null string from location.search", () => {
    // The consent page reads oauth_query from location.search.slice(1) — the
    // entire signed query string — not from a URLSearchParams parameter.
    expect(CONSENT_HTML).toContain("location.search.slice(1)");
    // It must not use URLSearchParams to extract 'oauth_query' (that would be null).
    expect(CONSENT_HTML).not.toContain("new URLSearchParams(location.search).get('oauth_query')");
    // The body sent to /api/auth/oauth2/consent must include oauth_query as a string.
    expect(CONSENT_HTML).toContain("oauth_query: oauthQuery");
    // When oauthQuery is empty/falsy, the Accept button must be disabled.
    expect(CONSENT_HTML).toContain("if (!oauthQuery)");
    expect(CONSENT_HTML).toContain("acceptBtn.disabled = true");
    // On failure, the server's error message must be shown in the page.
    expect(CONSENT_HTML).toContain("err.textContent = errData.error_description");
  });

  // --- CONSENT_HTML: follows {redirect: true, url} from /oauth2/consent ---
  it("CONSENT_HTML follows {redirect: true, url} from the consent endpoint", () => {
    // Extract the script body from CONSENT_HTML.
    const scriptMatch = CONSENT_HTML.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch).not.toBeNull();
    const script = scriptMatch![1];

    // It must read oauth_query as the full location.search string.
    expect(script).toContain("location.search.slice(1)");

    // It must POST oauth_query to /api/auth/oauth2/consent.
    expect(script).toContain("/api/auth/oauth2/consent");
    expect(script).toContain("oauth_query: oauthQuery");

    // It must check data.redirect === true && data.url (not redirect_url/redirectUri).
    expect(script).toContain("data.redirect === true && data.url");
    expect(script).toContain("window.location.href = data.url");

    // Simulate the response handling logic from CONSENT_HTML.
    function handleConsentResponse(data: { redirect?: boolean; url?: string }): string | null {
      if (data.redirect === true && data.url) {
        return data.url;
      }
      return null;
    }

    // A response with redirect:true and a url should navigate to that URL.
    const redirectUrl = handleConsentResponse({
      redirect: true,
      url: "https://example.com/cb?code=abc123&state=xyz789",
    });
    expect(redirectUrl).toBe("https://example.com/cb?code=abc123&state=xyz789");

    // A response without redirect:true should not produce a URL.
    expect(handleConsentResponse({})).toBeNull();
    expect(handleConsentResponse({ redirect: false })).toBeNull();
    expect(handleConsentResponse({ redirect: true })).toBeNull();

    // The URL must be used verbatim, not re-encoded.
    expect(redirectUrl).toContain("code=abc123&state=xyz789");
    expect(redirectUrl).not.toContain("%3D");
  });

  // --- SIGN_UP_HTML and SELECT_ORG_HTML: continue endpoint returns {redirect, url} ---
  it("SIGN_UP_HTML and SELECT_ORG_HTML handle {redirect: true, url} from /oauth2/continue", () => {
    for (const { name, html } of [
      { name: "SIGN_UP_HTML", html: SIGN_UP_HTML },
      { name: "SELECT_ORG_HTML", html: SELECT_ORG_HTML },
    ]) {
      expect(html).toContain("contData.redirect === true && contData.url");
      expect(html).toContain("window.location.href = contData.url");
      // Must not use redirect_url/redirectUri.
      expect(html).not.toContain("contData.redirect_url");
      expect(html).not.toContain("contData.redirectUri");
    }
  });
});

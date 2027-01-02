import type { QueryResult } from "pg";
import type { JWTPayload } from "jose";
import { ORG_CLAIM } from "./auth";
import { withSpan } from "./observability";

export type TenantRole = "member" | "admin";

export function isTenantAdminRole(role: TenantRole | undefined | null): boolean {
  return role === "admin";
}

export function eventSubscriptionAdminDeniedMessage(): string {
  return "Forbidden: event subscriptions require the admin role.";
}
export type TenantTier = "shared" | "enterprise";

// The shared tier uses the shared Hyperdrive binding. Enterprise companies
// use a different, dedicated binding recorded in the D1 tenants table.
export const SHARED_DATABASE_BINDING = "HYPERDRIVE";

// Resolved once per request from the verified token plus the current D1
// membership and tenants rows. It is passed explicitly to every tool,
// resource and prompt handler; no handler accepts a company or user ID as
// tool input.
export interface TenantContext {
  orgId: string;
  userId: string;
  role: TenantRole;
  tier: TenantTier;
  databaseBinding: string;
}

export type TenantResolution =
  | { ok: true; context: TenantContext }
  | { ok: false; status: number; body: string };

function forbidden(body: string): TenantResolution {
  return { ok: false, status: 403, body };
}

function tenantError(message: string): TenantResolution {
  return {
    ok: false,
    status: 500,
    body: JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32603, message },
      id: null,
    }),
  };
}

/**
 * Resolve the caller's tenant context from the verified token claims, the
 * current D1 membership row and the D1 tenants mapping.
 *
 * - orgId comes ONLY from the verified token claim, never from tool input.
 *   The user picks the company when they connect, and the token speaks for
 *   that one company for its whole life.
 * - userId comes from the verified token subject.
 * - role is read from the D1 membership row on every request, never from the
 *   token, so a demoted admin loses admin rights on the next call.
 * - membership is re-checked on every request, so a removed member is refused
 *   on the next call even while their token is still valid.
 * - tier and databaseBinding come from the D1 tenants row. A missing or
 *   malformed row fails closed with a server error; there is no silent
 *   fallback to the shared database.
 */
export async function resolveTenantContext(
  claims: JWTPayload,
  db: D1Database
): Promise<TenantResolution> {
  const orgId = claims[ORG_CLAIM];
  const userId = claims.sub;

  // Token must carry both a subject and an organization claim; there is no
  // default company and no fallback.
  if (typeof orgId !== "string" || orgId.length === 0) {
    return forbidden(
      JSON.stringify({
        jsonrpc: "2.0",
        error: {
          code: -32003,
          message: "No organization in access token. Sign in and select a company.",
        },
        id: null,
      })
    );
  }
  if (typeof userId !== "string" || userId.length === 0) {
    return forbidden(
      JSON.stringify({
        jsonrpc: "2.0",
        error: {
          code: -32003,
          message: "No subject in access token. Sign in and reconnect.",
        },
        id: null,
      })
    );
  }

  // Re-check membership and read the current role from D1 on every request.
  const membership = await db
    .prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
    .bind(userId, orgId)
    .first<{ role: string }>();

  if (!membership) {
    return forbidden(
      "Forbidden: you are not a member of this organization."
    );
  }

  // Only an explicit admin row grants admin rights; every other role is a
  // plain member, so an unknown future role can never inherit admin tools.
  const role: TenantRole = membership.role === "admin" ? "admin" : "member";

  // Tenant routing metadata lives in D1 beside the organization and member
  // rows. Read it with the verified orgId only. A missing row fails closed:
  // never quietly route an unknown tenant to the shared database.
  const routing = await loadTenantRouting(orgId, db);
  if (!routing.ok) {
    return tenantError(routing.message);
  }

  return {
    ok: true,
    context: {
      orgId,
      userId,
      role,
      tier: routing.routing.tier,
      databaseBinding: routing.routing.databaseBinding,
    },
  };
}

type TenantRouting = {
  tier: TenantTier;
  databaseBinding: string;
};

type TenantRoutingResult =
  | { ok: true; routing: TenantRouting }
  | { ok: false; message: string };

/**
 * Read and validate the D1 tenants row for one company. A missing or invalid
 * row fails closed: never quietly route an unknown tenant to the shared
 * database. Shared by per-request resolution and the background re-check.
 */
async function loadTenantRouting(
  orgId: string,
  db: D1Database
): Promise<TenantRoutingResult> {
  const tenant = await db
    .prepare("SELECT tier, database_binding FROM tenants WHERE org_id = ?")
    .bind(orgId)
    .first<{ tier: string; database_binding: string }>();

  if (!tenant) {
    return {
      ok: false,
      message: "Tenant database routing is not configured for this company.",
    };
  }

  if (tenant.tier !== "shared" && tenant.tier !== "enterprise") {
    return {
      ok: false,
      message: "Tenant database routing is invalid for this company.",
    };
  }
  const tier: TenantTier = tenant.tier;

  const databaseBinding = tenant.database_binding;
  if (typeof databaseBinding !== "string" || databaseBinding.length === 0) {
    return {
      ok: false,
      message: "Tenant database binding is missing for this company.",
    };
  }
  if (tier === "shared" && databaseBinding !== SHARED_DATABASE_BINDING) {
    return {
      ok: false,
      message: "Shared tier must use the shared database binding.",
    };
  }
  if (tier === "enterprise" && databaseBinding === SHARED_DATABASE_BINDING) {
    return {
      ok: false,
      message: "Enterprise tier must use a dedicated database binding.",
    };
  }

  return { ok: true, routing: { tier, databaseBinding } };
}

export type BackgroundTenantResult =
  | { ok: true; context: TenantContext }
  | {
      ok: false;
      // true = routing/config problem; retry the message rather than refuse.
      retryable: boolean;
      reason: string;
      // The routed tenant context (current role, or "member" when membership
      // is gone) so a refusal can still be recorded in the company's own
      // database. null when routing could not be resolved.
      tenant: TenantContext | null;
    };

/**
 * Re-check a background message's tenant envelope against D1 right before it
 * writes (queue consumer and dead-letter-queue consumer).
 *
 * The envelope's orgId and userId were captured from a verified request, but
 * the work runs later. A removed member or demoted admin must stop here. The
 * routing row is read even when membership is gone, so the caller can still
 * open the company's own database to mark the import refused; a missing or
 * invalid routing row is a retryable error, never a guess at a binding.
 */
export async function resolveBackgroundTenant(
  envelope: Pick<TenantEnvelope, "orgId" | "userId">,
  db: D1Database
): Promise<BackgroundTenantResult> {
  if (
    typeof envelope.orgId !== "string" ||
    envelope.orgId.length === 0 ||
    typeof envelope.userId !== "string" ||
    envelope.userId.length === 0
  ) {
    return {
      ok: false,
      retryable: false,
      reason: "the message has no valid tenant envelope",
      tenant: null,
    };
  }

  // Re-read membership and role from D1 now, never from the message alone.
  const membership = await db
    .prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
    .bind(envelope.userId, envelope.orgId)
    .first<{ role: string }>();

  const routing = await loadTenantRouting(envelope.orgId, db);
  if (!routing.ok) {
    return {
      ok: false,
      retryable: true,
      reason: routing.message,
      tenant: null,
    };
  }

  const tenant: TenantContext = {
    orgId: envelope.orgId,
    userId: envelope.userId,
    role: membership?.role === "admin" ? "admin" : "member",
    tier: routing.routing.tier,
    databaseBinding: routing.routing.databaseBinding,
  };

  if (!membership) {
    return {
      ok: false,
      retryable: false,
      reason: "the user is no longer a member of this company",
      tenant,
    };
  }

  return { ok: true, context: tenant };
}

// Keep the old name available for callers that imported it from here while
// the server moves to the tenant-context name.
export const resolveAuthContext = resolveTenantContext;

// ============================================================================
// Tenant-scoped names and envelopes
// ============================================================================

function assertNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function assertTenantContext(ctx: TenantContext | null | undefined): TenantContext {
  if (!ctx || typeof ctx !== "object") {
    throw new Error("A tenant context is required");
  }
  assertNonEmptyString(ctx.orgId, "TenantContext.orgId");
  return ctx;
}

/**
 * Build a Workers KV key that starts with the verified company:
 * `org:<orgId>:<part>:...`.
 *
 * Every KV key for company data must be built with this helper from the
 * request's TenantContext, never from model or tool input.
 */
export function tenantKey(ctx: TenantContext, ...parts: string[]): string {
  const tenant = assertTenantContext(ctx);
  if (parts.length === 0) {
    throw new Error("tenantKey requires at least one key part");
  }
  const cleanParts = parts.map((part, index) =>
    assertNonEmptyString(part, `tenantKey part ${index + 1}`)
  );
  return `org:${tenant.orgId}:${cleanParts.join(":")}`;
}

/**
 * Build a Durable Object name from the verified company and user:
 * `org:<orgId>:user:<userId>`.
 *
 * The name always comes from TenantContext, never from tool input, so two
 * users with the same user ID in different companies never share an object.
 */
export function tenantObjectName(ctx: TenantContext): string {
  const tenant = assertTenantContext(ctx);
  const userId = assertNonEmptyString(tenant.userId, "TenantContext.userId");
  return `org:${tenant.orgId}:user:${userId}`;
}

/**
 * Company-scoped Durable Object name: `org:<orgId>`.
 * Used for per-company state (e.g. CompanyState). Same name as the inline
 * construction it replaces.
 */
export function companyObjectName(orgId: string): string {
  return `org:${orgId}`;
}

/**
 * User-scoped Durable Object name: `org:<orgId>:user:<userId>`.
 * Use when you have verified org/user IDs but not a full TenantContext (e.g.
 * a queue consumer re-checking a message envelope). Produces the exact same
 * name as tenantObjectName for the same IDs.
 */
export function userObjectName(orgId: string, userId: string): string {
  return `org:${orgId}:user:${userId}`;
}

/**
 * The company, user and request carried with later background work: queue
 * messages, Workflow parameters, tasks and events. Handlers must re-check the
 * user's current membership and role before acting on it.
 */
export type TenantEnvelope = {
  orgId: string;
  userId: string;
  requestId: string;
};

// ============================================================================
// Tenant-scoped database transactions
// ============================================================================

export type TenantTx = {
  query(sql: string, params?: unknown[]): Promise<QueryResult>;
};
export type TenantScope = Pick<TenantContext, "orgId">;

interface TenantClient extends TenantTx {
  release?(): void;
}

interface TenantPool {
  connect(): Promise<TenantClient>;
}

async function runTenantTransaction<T>(
  client: TenantTx,
  ctx: TenantScope,
  fn: (tx: TenantTx) => Promise<T>
): Promise<T> {
  if (!ctx || typeof ctx.orgId !== "string" || ctx.orgId.length === 0) {
    throw new Error("forTenant requires a non-empty orgId");
  }

  return withSpan("db.tenant_transaction", { orgId: ctx.orgId }, async () => {
    await client.query("begin");
    try {
      // true = transaction-local, so the setting is cleared at commit/rollback.
      await client.query(
        "select set_config('app.tenant_id', $1, true)",
        [ctx.orgId]
      );
      const result = await fn(client);
      await client.query("commit");
      return result;
    } catch (err) {
      try {
        await client.query("rollback");
      } catch {
        // Preserve the original error.
      }
      throw err;
    }
  });
}

// Binds the tenant transaction helper to a Pool for tests and CLI scripts.
// Each call checks out a connection, runs one transaction with the company
// set transaction-locally, and releases the connection even on error.
export function createTenantDb(pool: TenantPool) {
  return {
    async forTenant<T>(
      ctx: TenantScope,
      fn: (tx: TenantTx) => Promise<T>
    ): Promise<T> {
      if (!ctx || typeof ctx.orgId !== "string" || ctx.orgId.length === 0) {
        throw new Error("forTenant requires a non-empty orgId");
      }

      const client = await pool.connect();
      try {
        return await runTenantTransaction(client, ctx, fn);
      } finally {
        client.release?.();
      }
    },
  };
}

// Binds the tenant transaction helper to a request-scoped pg Client created
// by the tenant router. The Worker never keeps a pool in module scope.
export function createTenantDbFromClient(client: TenantTx) {
  return {
    async forTenant<T>(
      ctx: TenantScope,
      fn: (tx: TenantTx) => Promise<T>
    ): Promise<T> {
      return runTenantTransaction(client, ctx, fn);
    },
  };
}

export type TenantDb = ReturnType<typeof createTenantDb>;

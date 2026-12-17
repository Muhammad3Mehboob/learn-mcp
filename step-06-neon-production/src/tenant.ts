import type { Pool, PoolClient } from "pg";

// The company comes only from the verified auth context, never from tool input.
export interface TenantContext {
  orgId: string;
}

export type TenantTx = Pick<PoolClient, "query">;

// Binds the tenant transaction helper to a pg Pool. Each call uses one
// transaction, sets app.tenant_id transaction-locally, and releases the
// connection even on error so a pooled connection never carries a company.
export function createTenantDb(pool: Pool) {
  return {
    async forTenant<T>(
      ctx: TenantContext,
      fn: (tx: TenantTx) => Promise<T>
    ): Promise<T> {
      if (!ctx || typeof ctx.orgId !== "string" || ctx.orgId.length === 0) {
        throw new Error("forTenant requires a non-empty orgId");
      }

      const client = await pool.connect();
      try {
        await client.query("begin");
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
          // Preserve the original error; the connection is still released.
        }
        throw err;
      } finally {
        client.release();
      }
    },
  };
}

export type TenantDb = ReturnType<typeof createTenantDb>;

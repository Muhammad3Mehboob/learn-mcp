import type { Client } from "pg";
import { createPgClient } from "./db";
import {
  SHARED_DATABASE_BINDING,
  type TenantContext,
} from "./tenant";

// Binding names are stored in D1's tenants.database_binding column, never
// connection strings or passwords. Only Hyperdrive bindings are routable.
export const DATABASE_BINDING_PATTERN = /^HYPERDRIVE(?:_[A-Z0-9_]+)?$/;

export interface ResolvedDatabaseBinding {
  name: string;
  binding: Hyperdrive;
}

function isHyperdrive(value: unknown): value is Hyperdrive {
  if (!value || typeof value !== "object") return false;
  const connectionString = (value as { connectionString?: unknown })
    .connectionString;
  return typeof connectionString === "string" && connectionString.length > 0;
}

/**
 * Select the Hyperdrive binding for a resolved tenant. The only caller input
 * is the TenantContext built from the verified token, D1 membership and the
 * D1 tenants row; no tool argument can choose a binding or tier.
 */
export function resolveTenantBinding(
  tenant: Pick<TenantContext, "tier" | "databaseBinding">,
  env: Env | Record<string, unknown>
): ResolvedDatabaseBinding {
  const name = tenant.databaseBinding;

  if (typeof name !== "string" || !DATABASE_BINDING_PATTERN.test(name)) {
    throw new Error("Invalid tenant database binding");
  }

  if (tenant.tier === "shared") {
    if (name !== SHARED_DATABASE_BINDING) {
      throw new Error("Shared tier must use the shared database binding");
    }
  } else if (tenant.tier === "enterprise") {
    if (name === SHARED_DATABASE_BINDING) {
      throw new Error("Enterprise tier must use a dedicated database binding");
    }
  } else {
    throw new Error("Unknown tenant tier");
  }

  const raw = (env as Record<string, unknown>)[name];
  if (!isHyperdrive(raw)) {
    throw new Error("Tenant Hyperdrive binding is not configured");
  }

  return { name, binding: raw };
}

export type TenantClientFactory = (connectionString: string) => Client;

/**
 * Return a connected request-scoped pg.Client for the tenant's chosen database.
 *
 * Shared-tier companies resolve to the shared HYPERDRIVE binding; enterprise
 * companies resolve to their own dedicated Hyperdrive binding and Neon
 * database. The caller runs every query through forTenant, which sets the
 * company for one transaction only.
 */
export async function createTenantDbClient(
  tenant: TenantContext,
  env: Env | Record<string, unknown>,
  createClient: TenantClientFactory = createPgClient
): Promise<{ client: Client; bindingName: string }> {
  const { name, binding } = resolveTenantBinding(tenant, env);
  const client = createClient(binding.connectionString);
  try {
    await client.connect();
  } catch (err) {
    // Close a client that failed during connect so its socket cannot leak.
    await client.end().catch(() => {});
    throw err;
  }
  return { client, bindingName: name };
}

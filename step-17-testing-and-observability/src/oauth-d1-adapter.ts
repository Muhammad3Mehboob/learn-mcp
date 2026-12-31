import { createKyselyAdapter, kyselyAdapter } from "@better-auth/kysely-adapter";
import { safeJSONParse } from "@better-auth/core/utils/json";
import type { D1Database } from "@cloudflare/workers-types";

/**
 * Array fields in the oauthClient table that Better Auth stores as JSON text
 * but reads back expecting a parsed Array. On D1/SQLite, the Kysely adapter
 * does NOT automatically encode/decode these JSON fields, so we must handle
 * JSON serialization/deserialization ourselves.
 *
 * Writing: our custom DCR endpoint calls JSON.stringify() before binding.
 * Reading: this adapter calls safeJSONParse() after fetching from D1.
 *
 * Without this wrapper, Better Auth calls .find() on a JSON string and the
 * OAuth authorize endpoint fails with "invalid_redirect", breaking the entire
 * OAuth flow and causing "The connector's server isn't responding" in Claude.
 */
const JSON_ARRAY_FIELDS = new Set([
  "redirectUris",
  "grantTypes",
  "responseTypes",
  "postLogoutRedirectUris",
  "scopes",
]);

function parseJsonArrayFields(row: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!row) return null;
  const result: Record<string, unknown> = { ...row };
  for (const field of JSON_ARRAY_FIELDS) {
    const value = result[field];
    if (typeof value === "string") {
      const parsed = safeJSONParse(value);
      if (parsed !== null && Array.isArray(parsed)) {
        result[field] = parsed;
      }
    }
  }
  return result;
}

export async function createOAuthD1Adapter(d1: D1Database) {
  const { kysely, databaseType, transaction } = await createKyselyAdapter({
    database: d1,
  });
  if (!kysely) {
    throw new Error("Failed to initialize Kysely adapter for D1");
  }
  const base = kyselyAdapter(kysely, {
    type: databaseType || "sqlite",
    transaction,
  })({});

  return {
    ...base,
    async findOne(input: Parameters<typeof base.findOne>[0]) {
      const row: Record<string, unknown> | null = await base.findOne(input);
      return parseJsonArrayFields(row);
    },
    async findMany(input: Parameters<typeof base.findMany>[0]) {
      const rows: Record<string, unknown>[] = await base.findMany(input);
      return rows.map((row) => parseJsonArrayFields(row));
    },
  };
}
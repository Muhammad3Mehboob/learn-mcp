import { z } from "zod";
import { SafeToolError } from "./safety";
import { tenantKey, type TenantContext, type TenantDb, type TenantTx } from "./tenant";

// ============================================================================
// Per-company settings: validation, KV cache and Neon persistence
// ============================================================================
// Settings are scoped to the verified company in TenantContext. Reads go
// through the Workers KV cache first (key `org:<orgId>:settings`) and then the
// company's tenant database inside forTenant, where forced RLS also applies.
// Updates write inside forTenant and clear the KV entry.

export const CompanySettingsSchema = z
  .object({
    currency: z
      .string()
      .regex(
        /^[A-Z]{3}$/,
        "Currency must be a three-letter uppercase ISO code, such as USD."
      ),
    fiscal_year_start_month: z
      .number()
      .int()
      .min(1, "Fiscal year start month must be between 1 and 12.")
      .max(12, "Fiscal year start month must be between 1 and 12."),
    sales_threshold_cents: z
      .number()
      .int()
      .min(0, "Sales threshold must be zero or more cents.")
      .max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

export const UpdateCompanySettingsInput = z
  .object({
    currency: z
      .string()
      .regex(
        /^[A-Z]{3}$/,
        "Currency must be a three-letter uppercase ISO code, such as USD."
      )
      .optional()
      .describe("Three-letter uppercase currency code, for example USD."),
    fiscal_year_start_month: z
      .number()
      .int()
      .min(1)
      .max(12)
      .optional()
      .describe("Month the fiscal year starts, 1 (January) through 12 (December)."),
    sales_threshold_cents: z
      .number()
      .int()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER)
      .optional()
      .describe("Sales threshold in whole cents, zero or more."),
  })
  .strict()
  .refine((value) => Object.values(value).some((v) => v !== undefined), {
    message: "Provide at least one setting to update.",
  });

export type CompanySettings = z.infer<typeof CompanySettingsSchema>;
export type UpdateCompanySettingsArgs = z.infer<typeof UpdateCompanySettingsInput>;

export const DEFAULT_COMPANY_SETTINGS: CompanySettings = {
  currency: "USD",
  fiscal_year_start_month: 1,
  sales_threshold_cents: 0,
};

export const SETTINGS_CACHE_TTL_SECONDS = 300;

// The subset of Workers KV the settings cache uses. KVNamespace satisfies it;
// tests pass an in-memory fake.
export interface SettingsKv {
  get(key: string): Promise<string | null>;
  put(
    key: string,
    value: string,
    options?: { expirationTtl?: number }
  ): Promise<void>;
  delete(key: string): Promise<void>;
}

export type CompanySettingsSource = "kv" | "database" | "defaults";

export interface CompanySettingsResult {
  settings: CompanySettings;
  source: CompanySettingsSource;
}

function logSettingsCacheIssue(
  orgId: string,
  operation: "get" | "put" | "delete"
): void {
  try {
    console.error(
      JSON.stringify({
        event: "settings_cache_error",
        orgId,
        operation,
        time: new Date().toISOString(),
      })
    );
  } catch {
    // Logging must never change a settings result.
  }
}

function parseSettingsRow(row: Record<string, unknown>): CompanySettings {
  return CompanySettingsSchema.parse({
    currency: String(row.currency),
    fiscal_year_start_month: Number(row.fiscal_year_start_month),
    sales_threshold_cents: Number(row.sales_threshold_cents),
  });
}

async function loadSettingsFromDatabase(
  tx: TenantTx,
  orgId: string
): Promise<CompanySettings | null> {
  const res = await tx.query(
    `select currency, fiscal_year_start_month, sales_threshold_cents
     from public.company_settings
     where org_id = $1`,
    [orgId]
  );
  const row = res.rows[0];
  return row ? parseSettingsRow(row) : null;
}

function parseCachedSettings(raw: string): CompanySettings | null {
  try {
    const parsed = CompanySettingsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Read a company's settings from the KV cache or its tenant database.
 *
 * The cache key is built only from the verified TenantContext. A cache miss
 * reads Neon inside forTenant so forced RLS applies, and defaults are returned
 * when the company has no row yet. Corrupt cache values are discarded.
 */
export async function getCompanySettings(
  ctx: TenantContext,
  tenantDb: TenantDb,
  kv: SettingsKv
): Promise<CompanySettingsResult> {
  const key = tenantKey(ctx, "settings");

  let raw: string | null = null;
  try {
    raw = await kv.get(key);
  } catch {
    logSettingsCacheIssue(ctx.orgId, "get");
  }

  if (raw !== null) {
    const cached = parseCachedSettings(raw);
    if (cached) return { settings: cached, source: "kv" };
    try {
      await kv.delete(key);
    } catch {
      logSettingsCacheIssue(ctx.orgId, "delete");
    }
  }

  const stored = await tenantDb.forTenant(ctx, (tx) =>
    loadSettingsFromDatabase(tx, ctx.orgId)
  );

  if (!stored) {
    return { settings: { ...DEFAULT_COMPANY_SETTINGS }, source: "defaults" };
  }

  try {
    await kv.put(key, JSON.stringify(stored), {
      expirationTtl: SETTINGS_CACHE_TTL_SECONDS,
    });
  } catch {
    // The database value is already authoritative; a cache outage only makes
    // the next read slower.
    logSettingsCacheIssue(ctx.orgId, "put");
  }

  return { settings: stored, source: "database" };
}

/**
 * Update a company's settings inside forTenant and clear its KV cache entry.
 *
 * Partial updates merge over the current row (or the defaults when none
 * exists), then upsert with org_id bound from TenantContext. Forced RLS backs
 * the write and the explicit org_id filter is defense in depth.
 */
export async function updateCompanySettings(
  ctx: TenantContext,
  tenantDb: TenantDb,
  kv: SettingsKv,
  input: UpdateCompanySettingsArgs
): Promise<CompanySettings> {
  const saved = await tenantDb.forTenant(ctx, async (tx) => {
    const current = await loadSettingsFromDatabase(tx, ctx.orgId);
    const merged = CompanySettingsSchema.parse({
      ...(current ?? DEFAULT_COMPANY_SETTINGS),
      ...input,
    });

    const res = await tx.query(
      `insert into public.company_settings
         (org_id, currency, fiscal_year_start_month, sales_threshold_cents, updated_at)
       values ($1, $2, $3, $4, now())
       on conflict (org_id) do update
         set currency = excluded.currency,
             fiscal_year_start_month = excluded.fiscal_year_start_month,
             sales_threshold_cents = excluded.sales_threshold_cents,
             updated_at = now()
         where public.company_settings.org_id = $1
       returning currency, fiscal_year_start_month, sales_threshold_cents`,
      [
        ctx.orgId,
        merged.currency,
        merged.fiscal_year_start_month,
        merged.sales_threshold_cents,
      ]
    );
    const row = res.rows[0];
    if (!row) {
      throw new SafeToolError("Company settings could not be saved.");
    }
    return parseSettingsRow(row);
  });

  const key = tenantKey(ctx, "settings");
  try {
    await kv.delete(key);
  } catch {
    logSettingsCacheIssue(ctx.orgId, "delete");
    // A stale cache value must not outlive the update. Best-effort replace it
    // with the saved settings, then report a recoverable failure so the caller
    // can retry (the update is idempotent).
    try {
      await kv.put(key, JSON.stringify(saved), {
        expirationTtl: SETTINGS_CACHE_TTL_SECONDS,
      });
    } catch {
      logSettingsCacheIssue(ctx.orgId, "put");
    }
    throw new SafeToolError(
      "Company settings were saved, but the settings cache could not be cleared. Retry the update."
    );
  }

  return saved;
}

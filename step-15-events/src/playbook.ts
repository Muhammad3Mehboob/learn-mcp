import { z } from "zod";
import { SafeToolError } from "./safety";
import type { TenantContext, TenantDb, TenantTx } from "./tenant";

// ============================================================================
// Per-company playbook: validation and Neon persistence
// ============================================================================
// The playbook is data only. The update_company_playbook tool is
// admin-only; members get a 403-style error before any argument is used.
// A missing row reads as defaults, and updates merge over the current
// row, exactly like the settings in ./settings.ts.

export const CompanyPlaybookSchema = z
  .object({
    monthly_sales_target_cents: z
      .number()
      .int()
      .min(0, "Monthly sales target must be zero or more cents.")
      .max(
        Number.MAX_SAFE_INTEGER,
        "Monthly sales target exceeds the safe integer range."
      ),
    product_terms: z
      .string()
      .min(1, "Product terms must not be empty.")
      .max(1000, "Product terms must be at most 1000 characters."),
    sign_off_steps: z
      .string()
      .min(1, "Sign-off steps must not be empty.")
      .max(1000, "Sign-off steps must be at most 1000 characters."),
  })
  .strict();

export const UpdateCompanyPlaybookInput = z
  .object({
    monthly_sales_target_cents: z
      .number()
      .int()
      .min(0)
      .max(Number.MAX_SAFE_INTEGER)
      .optional()
      .describe("Monthly sales target in whole cents, zero or more."),
    product_terms: z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .optional()
      .describe("Product terms text, at most 1000 characters."),
    sign_off_steps: z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .optional()
      .describe("Sign-off steps text, at most 1000 characters."),
  })
  .strict()
  .refine((value) => Object.values(value).some((v) => v !== undefined), {
    message: "Provide at least one playbook field to update.",
  });

export type CompanyPlaybook = z.infer<typeof CompanyPlaybookSchema>;
export type UpdateCompanyPlaybookArgs = z.infer<typeof UpdateCompanyPlaybookInput>;

export const DEFAULT_COMPANY_PLAYBOOK: CompanyPlaybook = {
  monthly_sales_target_cents: 0,
  product_terms: "not set",
  sign_off_steps: "not set",
};

function parsePlaybookRow(row: Record<string, unknown>): CompanyPlaybook {
  return CompanyPlaybookSchema.parse({
    monthly_sales_target_cents: Number(row.monthly_sales_target_cents),
    product_terms: String(row.product_terms),
    sign_off_steps: String(row.sign_off_steps),
  });
}

async function loadPlaybookFromDatabase(
  tx: TenantTx,
  orgId: string
): Promise<CompanyPlaybook> {
  const res = await tx.query(
    `select monthly_sales_target_cents, product_terms, sign_off_steps
     from public.company_playbook
     where org_id = $1`,
    [orgId]
  );
  const row = res.rows[0];
  return row ? parsePlaybookRow(row) : { ...DEFAULT_COMPANY_PLAYBOOK };
}

/**
 * Read a company's playbook from the tenant database inside forTenant.
 * A missing row yields the defaults; the transaction-local tenant makes
 * the row-level-security policy scope the read to this company.
 */
export async function getCompanyPlaybook(
  ctx: TenantContext,
  tenantDb: TenantDb
): Promise<CompanyPlaybook> {
  return tenantDb.forTenant(ctx, async (tx) =>
    loadPlaybookFromDatabase(tx, ctx.orgId)
  );
}

/**
 * Merge a partial update over the current row (or the defaults when no
 * row exists), then upsert with org_id bound from TenantContext.
 */
export async function updateCompanyPlaybook(
  ctx: TenantContext,
  tenantDb: TenantDb,
  input: UpdateCompanyPlaybookArgs
): Promise<CompanyPlaybook> {
  return tenantDb.forTenant(ctx, async (tx) => {
    const current = await loadPlaybookFromDatabase(tx, ctx.orgId);
    const merged = CompanyPlaybookSchema.parse({
      ...current,
      ...input,
    });

    const res = await tx.query(
      `insert into public.company_playbook
         (org_id, monthly_sales_target_cents, product_terms, sign_off_steps, updated_at)
       values ($1, $2, $3, $4, now())
       on conflict (org_id) do update
         set monthly_sales_target_cents = excluded.monthly_sales_target_cents,
             product_terms = excluded.product_terms,
             sign_off_steps = excluded.sign_off_steps,
             updated_at = now()
       where public.company_playbook.org_id = $1
      returning monthly_sales_target_cents, product_terms, sign_off_steps`,
      [
        ctx.orgId,
        merged.monthly_sales_target_cents,
        merged.product_terms,
        merged.sign_off_steps,
      ]
    );
    const row = res.rows[0];
    if (!row) {
      throw new SafeToolError("Company playbook could not be saved.");
    }
    return parsePlaybookRow(row);
  });
}

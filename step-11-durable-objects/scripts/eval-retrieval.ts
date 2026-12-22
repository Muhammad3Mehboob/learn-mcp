// Retrieval eval: run evals/retrieval.json (policies) and
// evals/product_retrieval.json (products) against the company data.
//
//   npm run eval:retrieval          # real bge-m3 on Workers AI (production branches)
//   npm run eval:retrieval:ci       # deterministic test embedder on the test branch
//   EMBEDDER=test npm run eval:retrieval
//
// Each eval file has separate baselines under minimums.real (bge-m3) and
// minimums.test (the deterministic test embedder), because the two embedders
// have different similarity scales and retrieval quality.
//
// Real mode appends nothing to the database: it reads the stored passages and
// product descriptions and embeds each question with the same bge-m3 model the
// stored vectors used, calling Workers AI's REST API with WORKERS_AI_API_TOKEN
// and CLOUDFLARE_ACCOUNT_ID from the git-ignored .env (or your shell). Owner
// URLs come from the git-ignored .env.tenants, exactly like `npm run embed`.
//
// Test mode (CI) uses the deterministic test embedder and the test branch
// (TEST_DATABASE_URL from .dev.vars.test or the environment). It loads each
// company's policies and product catalog under temporary eval org IDs, runs
// both question sets and thresholds, then removes those orgs' rows. It needs
// no network to Workers AI and no Cloudflare login.
//
// The script reports found-in-top-three for answerable questions and correct
// abstentions for off-topic questions, and exits non-zero if either falls
// below the active baseline for its embedder.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import {
  EMBEDDING_MODEL,
  EmbeddingError,
  deterministicTestEmbedding,
  type EmbeddingAi,
  type EmbeddingEnvironment,
} from "../src/embeddings";
import {
  addPolicyDocument,
  findProducts,
  minSimilarityFor,
  searchSalesPolicy,
  type PolicySearchResult,
  type ProductSearchResult,
} from "../src/retrieval";
import { createTenantDb } from "../src/tenant";
import { SALES_POLICIES, type PolicyVariant } from "../data/sales-policies";

const STEP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENV_PATH = resolve(STEP_DIR, ".env");
const TENANT_ENV_PATH = resolve(STEP_DIR, ".env.tenants");
const TEST_ENV_PATH = resolve(STEP_DIR, ".dev.vars.test");
const POLICY_EVAL_PATH = resolve(STEP_DIR, "evals", "retrieval.json");
const PRODUCT_EVAL_PATH = resolve(STEP_DIR, "evals", "product_retrieval.json");

const TEST_ORGS: Record<PolicyVariant, string> = {
  shared: "org-eval-shared",
  enterprise: "org-eval-enterprise",
};
const PRODUCT_EVAL_LIMIT = 5;

function parseEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(path)) return out;
  for (const rawLine of readFileSync(path, "utf8")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const value = line
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    if (key && value) out[key] = value;
  }
  return out;
}

function loadLocalEnv(path: string): void {
  for (const [key, value] of Object.entries(parseEnvFile(path))) {
    if (!process.env[key]) process.env[key] = value;
  }
}

function requirePostgresUrl(url: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid database URL for ${label}`);
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(`Database URL for ${label} must start with postgres://`);
  }
  return url;
}

function loadTenantUrls(): Record<string, string> {
  const rawJson =
    process.env.TENANT_DATABASE_URLS ?? process.env.EMBED_TENANT_URLS;
  if (rawJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new Error(
        "TENANT_DATABASE_URLS must be a JSON object of binding -> URL"
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(
        "TENANT_DATABASE_URLS must be a JSON object of binding -> URL"
      );
    }
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === "string" && entry[1].length > 0
      )
    );
  }
  return parseEnvFile(TENANT_ENV_PATH);
}

function createRestAi(token: string, accountId: string): EmbeddingAi {
  return {
    async run(model, input) {
      if (model !== EMBEDDING_MODEL) {
        throw new EmbeddingError(
          `Unexpected embedding model '${model}'; this eval uses ${EMBEDDING_MODEL}.`
        );
      }
      const texts = Array.isArray(input.text) ? input.text : [input.text];
      let response: Response;
      try {
        response = await fetch(
          `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${model}`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ text: texts }),
          }
        );
      } catch {
        throw new EmbeddingError(
          "Could not reach Workers AI. Check your network connection and try again."
        );
      }
      const payload = (await response.json().catch(() => null)) as {
        success?: boolean;
        errors?: Array<{ message?: string }>;
        result?: { data?: unknown };
      } | null;
      if (!response.ok || !payload || payload.success === false) {
        const messages = (payload?.errors ?? [])
          .map((entry) => entry.message)
          .filter((message): message is string => typeof message === "string");
        throw new EmbeddingError(
          `Workers AI embedding request failed (HTTP ${response.status})` +
            (messages.length > 0 ? `: ${messages.join("; ")}` : ".")
        );
      }
      return { data: payload.result?.data };
    },
  };
}

type EvalMode = "real" | "test";

interface Minimums {
  foundInTop3Percent: number;
  abstentionPercent: number;
}

interface EvalQuestionBase {
  id: string;
  company: PolicyVariant;
  question: string;
}

interface PolicyEvalQuestion extends EvalQuestionBase {
  expected: { documentId: string; line: number } | "abstain";
}

interface ProductEvalQuestion extends EvalQuestionBase {
  expected: { productId: string } | "abstain";
}

interface EvalFile<TQuestion> {
  minimums: Record<EvalMode, Minimums>;
  questions: TQuestion[];
}

function parseMinimums(raw: unknown, label: string): Record<EvalMode, Minimums> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${label} needs minimums.real and minimums.test`);
  }
  const record = raw as Record<string, unknown>;
  const read = (mode: EvalMode): Minimums => {
    const value = record[mode];
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(
        `${label} needs numeric minimums.${mode}.foundInTop3Percent and minimums.${mode}.abstentionPercent`
      );
    }
    const entry = value as Record<string, unknown>;
    const found = entry.foundInTop3Percent;
    const abstention = entry.abstentionPercent;
    if (
      typeof found !== "number" ||
      typeof abstention !== "number" ||
      !Number.isFinite(found) ||
      !Number.isFinite(abstention) ||
      found < 0 ||
      found > 100 ||
      abstention < 0 ||
      abstention > 100
    ) {
      throw new Error(
        `${label} needs numeric minimums.${mode}.foundInTop3Percent and minimums.${mode}.abstentionPercent between 0 and 100`
      );
    }
    return { foundInTop3Percent: found, abstentionPercent: abstention };
  };
  return { real: read("real"), test: read("test") };
}

function parseQuestionBase(
  entry: unknown,
  index: number,
  label: string
): EvalQuestionBase {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error(`${label} question ${index} is not an object`);
  }
  const record = entry as Record<string, unknown>;
  const id = record.id;
  const company = record.company;
  const question = record.question;
  if (typeof id !== "string" || id.length === 0) {
    throw new Error(`${label} question ${index} needs a non-empty id`);
  }
  if (company !== "shared" && company !== "enterprise") {
    throw new Error(`${label} question ${id} company must be "shared" or "enterprise"`);
  }
  if (typeof question !== "string" || question.trim().length === 0) {
    throw new Error(`${label} question ${id} needs non-empty text`);
  }
  return { id, company, question };
}

function loadPolicyEvalFile(): EvalFile<PolicyEvalQuestion> {
  const label = "evals/retrieval.json";
  const raw = JSON.parse(readFileSync(POLICY_EVAL_PATH, "utf8")) as {
    minimums?: unknown;
    questions?: unknown;
  };
  const minimums = parseMinimums(raw.minimums, label);
  if (!Array.isArray(raw.questions)) {
    throw new Error(`${label} needs a questions array`);
  }
  const questions: PolicyEvalQuestion[] = raw.questions.map((entry, index) => {
    const base = parseQuestionBase(entry, index, label);
    const record = entry as Record<string, unknown>;
    let expected: PolicyEvalQuestion["expected"];
    if (record.expected === "abstain") {
      expected = "abstain";
    } else if (
      record.expected &&
      typeof record.expected === "object" &&
      !Array.isArray(record.expected) &&
      typeof (record.expected as { documentId?: unknown }).documentId === "string" &&
      Number.isInteger((record.expected as { line?: unknown }).line) &&
      ((record.expected as { line: number }).line >= 1)
    ) {
      const exp = record.expected as { documentId: string; line: number };
      expected = { documentId: exp.documentId, line: exp.line };
    } else {
      throw new Error(
        `${label} question ${base.id} expected must be "abstain" or { documentId, line }`
      );
    }
    return { ...base, expected };
  });

  const hasAnswerable = questions.some((q) => q.expected !== "abstain");
  const hasAbstain = questions.some((q) => q.expected === "abstain");
  if (!hasAnswerable || !hasAbstain) {
    throw new Error(`${label} needs both answerable and abstention questions`);
  }
  return { minimums, questions };
}

function loadProductEvalFile(): EvalFile<ProductEvalQuestion> {
  const label = "evals/product_retrieval.json";
  const raw = JSON.parse(readFileSync(PRODUCT_EVAL_PATH, "utf8")) as {
    minimums?: unknown;
    questions?: unknown;
  };
  const minimums = parseMinimums(raw.minimums, label);
  if (!Array.isArray(raw.questions)) {
    throw new Error(`${label} needs a questions array`);
  }
  const questions: ProductEvalQuestion[] = raw.questions.map((entry, index) => {
    const base = parseQuestionBase(entry, index, label);
    const record = entry as Record<string, unknown>;
    let expected: ProductEvalQuestion["expected"];
    if (record.expected === "abstain") {
      expected = "abstain";
    } else if (
      record.expected &&
      typeof record.expected === "object" &&
      !Array.isArray(record.expected) &&
      typeof (record.expected as { productId?: unknown }).productId === "string" &&
      (record.expected as { productId: string }).productId.trim().length > 0
    ) {
      expected = {
        productId: (record.expected as { productId: string }).productId.trim(),
      };
    } else {
      throw new Error(
        `${label} question ${base.id} expected must be "abstain" or { productId }`
      );
    }
    return { ...base, expected };
  });

  const hasAnswerable = questions.some((q) => q.expected !== "abstain");
  const hasAbstain = questions.some((q) => q.expected === "abstain");
  if (!hasAnswerable || !hasAbstain) {
    throw new Error(`${label} needs both answerable and abstention questions`);
  }
  return { minimums, questions };
}

function describeResult(result: PolicySearchResult): string {
  if (result.abstained) return "abstained";
  return result.passages
    .map(
      (p) => `${p.document_id}:${p.line} (${p.similarity.toFixed(3)})`
    )
    .join(", ");
}

function describeProductResult(result: ProductSearchResult): string {
  if (result.abstained) return "abstained";
  return result.products
    .slice(0, 3)
    .map(
      (p) => `${p.product_id} (${p.match}, ${p.similarity.toFixed(3)})`
    )
    .join(", ");
}

async function discoverOrgId(
  pool: Pool,
  binding: string,
  variant: PolicyVariant
): Promise<string> {
  const override =
    variant === "shared"
      ? process.env.EVAL_ORG_SHARED
      : process.env.EVAL_ORG_ENTERPRISE;
  if (override && override.trim()) return override.trim();

  const rows = await pool.query(
    `select distinct org_id from (
       select org_id from public.company_settings
       union
       select org_id from public.products
     ) as orgs
     where org_id <> 'demo-org'
     order by org_id`
  );
  if (rows.rows.length === 0) {
    throw new Error(
      `No company rows found in ${binding}. Seed the company's sales data and run npm run embed first.`
    );
  }
  if (rows.rows.length > 1) {
    throw new Error(
      `Found ${rows.rows.length} companies in ${binding}; set EVAL_ORG_${variant.toUpperCase()} to choose one.`
    );
  }
  return String(rows.rows[0].org_id);
}

interface CompanyTarget {
  variant: PolicyVariant;
  orgId: string;
  pool: Pool;
  poolLabel: string;
}

async function clearTestRows(pool: Pool): Promise<void> {
  await pool
    .query("delete from public.policy_documents where org_id in ($1, $2)", [
      TEST_ORGS.shared,
      TEST_ORGS.enterprise,
    ])
    .catch(() => {});
  await pool
    .query("delete from public.products where org_id in ($1, $2)", [
      TEST_ORGS.shared,
      TEST_ORGS.enterprise,
    ])
    .catch(() => {});
  await pool
    .query("delete from public.categories where org_id in ($1, $2)", [
      TEST_ORGS.shared,
      TEST_ORGS.enterprise,
    ])
    .catch(() => {});
}

async function seedTestProducts(pool: Pool): Promise<void> {
  const categories = await pool.query(
    `select category_id, name
     from public.categories
     where org_id = 'demo-org'
     order by category_id`
  );
  const products = await pool.query(
    `select product_id, category_id, name, sku, price_cents, description
     from public.products
     where org_id = 'demo-org'
       and description is not null
       and length(trim(description)) > 0
     order by product_id`
  );
  if (categories.rows.length === 0 || products.rows.length === 0) {
    throw new Error(
      "Test branch has no demo-org product descriptions; apply migration 0009 first."
    );
  }

  for (const variant of ["shared", "enterprise"] as const) {
    const orgId = TEST_ORGS[variant];
    for (const category of categories.rows as Array<{
      category_id: string;
      name: string;
    }>) {
      await pool.query(
        `insert into public.categories (org_id, category_id, name)
         values ($1, $2, $3)`,
        [orgId, category.category_id, category.name]
      );
    }
    for (const product of products.rows as Array<{
      product_id: string;
      category_id: string;
      name: string;
      sku: string;
      price_cents: number;
      description: string;
    }>) {
      const vector = deterministicTestEmbedding(String(product.description));
      await pool.query(
        `insert into public.products
           (org_id, product_id, category_id, name, sku, price_cents,
            description, description_embedding)
         values ($1, $2, $3, $4, $5, $6, $7, $8::vector)`,
        [
          orgId,
          product.product_id,
          product.category_id,
          product.name,
          product.sku,
          product.price_cents,
          product.description,
          JSON.stringify(vector),
        ]
      );
    }
  }
}

async function main(): Promise<void> {
  loadLocalEnv(ENV_PATH);

  const cliTest = process.argv.includes("--test");
  const envTest = (process.env.EMBEDDER ?? "").trim().toLowerCase() === "test";
  const testMode = cliTest || envTest;
  const mode: EvalMode = testMode ? "test" : "real";

  const policyEval = loadPolicyEvalFile();
  const productEval = loadProductEvalFile();
  const embeddingEnv: EmbeddingEnvironment = testMode
    ? { EMBEDDER: "test" }
    : {
        AI: createRestAi(
          (() => {
            const token = (process.env.WORKERS_AI_API_TOKEN ?? "").trim();
            if (!token) {
              const hint = process.env.CLOUDFLARE_API_TOKEN
                ? " CLOUDFLARE_API_TOKEN is deliberately not used; use a separate WORKERS_AI_API_TOKEN."
                : "";
              throw new Error(
                "WORKERS_AI_API_TOKEN is not set. Put it in the git-ignored .env or your shell environment." +
                  hint
              );
            }
            return token;
          })(),
          (() => {
            const accountId = (process.env.CLOUDFLARE_ACCOUNT_ID ?? "").trim();
            if (!accountId) {
              throw new Error(
                "CLOUDFLARE_ACCOUNT_ID is not set. Copy it from `npx cf whoami` into the git-ignored .env or your shell environment."
              );
            }
            return accountId;
          })()
        ),
        EMBEDDER: "workers-ai",
      };

  const policyThreshold = minSimilarityFor(embeddingEnv, "policy");
  const productThreshold = minSimilarityFor(embeddingEnv, "product");
  const modeLabel = testMode
    ? "deterministic test embedder (EMBEDDER=test)"
    : `real model ${EMBEDDING_MODEL}`;
  console.log(
    `Retrieval eval with ${modeLabel}; policy threshold ${policyThreshold}, product threshold ${productThreshold}.`
  );

  const targets: CompanyTarget[] = [];
  let testPool: Pool | undefined;

  try {
    if (testMode) {
      const testUrl =
        process.env.TEST_DATABASE_URL ||
        parseEnvFile(TEST_ENV_PATH).TEST_DATABASE_URL;
      if (!testUrl) {
        throw new Error(
          "TEST_DATABASE_URL is not set. Add it to .dev.vars.test (or the environment) for the test-embedder eval."
        );
      }
      const pool = new Pool({
        connectionString: requirePostgresUrl(testUrl, "TEST_DATABASE_URL"),
      });
      pool.on("error", () => {});
      testPool = pool;
      try {
        // Start clean so a previous interrupted run cannot affect results.
        await clearTestRows(pool);
        const tenantDb = createTenantDb(pool);
        for (const variant of ["shared", "enterprise"] as const) {
          const orgId = TEST_ORGS[variant];
          for (const document of SALES_POLICIES[variant]) {
            await addPolicyDocument(embeddingEnv, tenantDb, { orgId }, {
              documentId: document.documentId,
              title: document.title,
              text: document.text,
            });
          }
          targets.push({
            variant,
            orgId,
            pool,
            poolLabel: variant === "shared" ? "TEST shared" : "TEST enterprise",
          });
        }
        await seedTestProducts(pool);
      } catch (err) {
        await clearTestRows(pool);
        await pool.end().catch(() => {});
        testPool = undefined;
        throw err;
      }
    } else {
      const urls = loadTenantUrls();
      const bindings: Array<{ variant: PolicyVariant; binding: string }> = [
        { variant: "shared", binding: "HYPERDRIVE" },
        { variant: "enterprise", binding: "HYPERDRIVE_ENTERPRISE" },
      ];
      try {
        for (const { variant, binding } of bindings) {
          const url = urls[binding];
          if (!url) {
            throw new Error(
              `Missing ${binding} owner database URL in .env.tenants`
            );
          }
          const pool = new Pool({
            connectionString: requirePostgresUrl(url, binding),
            connectionTimeoutMillis: 10000,
          });
          pool.on("error", () => {});
          targets.push({ variant, orgId: "", pool, poolLabel: binding });
        }
        for (const target of targets) {
          target.orgId = await discoverOrgId(
            target.pool,
            target.poolLabel,
            target.variant
          );
        }
      } catch (err) {
        for (const target of targets) {
          await target.pool.end().catch(() => {});
        }
        targets.length = 0;
        throw err;
      }
    }

    // Every evaluated company needs stored vectors from its own embedder run.
    for (const target of targets) {
      const tenantDb = createTenantDb(target.pool);
      const counts = await tenantDb.forTenant(
        { orgId: target.orgId },
        async (tx) => {
          const res = await tx.query(
            `select
               (select count(*)::int from public.policy_passages
                 where org_id = $1) as passages,
               (select count(*)::int from public.products
                 where org_id = $1
                   and description is not null
                   and description_embedding is not null) as products`,
            [target.orgId]
          );
          const row = res.rows[0] as
            | { passages?: unknown; products?: unknown }
            | undefined;
          return {
            passages: Number(row?.passages ?? 0),
            products: Number(row?.products ?? 0),
          };
        }
      );
      if (counts.passages === 0) {
        throw new Error(
          `No policy passages stored for ${target.poolLabel} company ${target.orgId}. Run npm run embed first.`
        );
      }
      if (counts.products === 0) {
        throw new Error(
          `No product embeddings stored for ${target.poolLabel} company ${target.orgId}. Run npm run embed first.`
        );
      }
    }

    const policyBaseline = policyEval.minimums[mode];
    console.log(`\nPolicy retrieval questions (${policyEval.questions.length}):`);
    let policyFoundHits = 0;
    let policyFoundTotal = 0;
    let policyAbstainHits = 0;
    let policyAbstainTotal = 0;

    for (const question of policyEval.questions) {
      const target = targets.find((t) => t.variant === question.company);
      if (!target) {
        throw new Error(`No company target for ${question.company}`);
      }
      const tenantDb = createTenantDb(target.pool);
      const result = await searchSalesPolicy(
        embeddingEnv,
        tenantDb,
        { orgId: target.orgId },
        question.question
      );

      if (question.expected === "abstain") {
        policyAbstainTotal += 1;
        const ok = result.abstained;
        if (ok) policyAbstainHits += 1;
        console.log(
          `${ok ? "PASS" : "FAIL"} ${question.id} [${question.company}] abstain: ` +
            `expected abstain, got ${describeResult(result)}`
        );
      } else {
        policyFoundTotal += 1;
        const expected = question.expected;
        const ok = result.passages.some(
          (p) =>
            p.document_id === expected.documentId && p.line === expected.line
        );
        if (ok) policyFoundHits += 1;
        console.log(
          `${ok ? "PASS" : "FAIL"} ${question.id} [${question.company}] top-3: ` +
            `expected ${expected.documentId}:${expected.line}, got ${describeResult(result)}`
        );
      }
    }

    const policyFoundPercent =
      policyFoundTotal > 0 ? (policyFoundHits / policyFoundTotal) * 100 : 0;
    const policyAbstainPercent =
      policyAbstainTotal > 0
        ? (policyAbstainHits / policyAbstainTotal) * 100
        : 0;
    console.log(
      `\nPolicy found in top three: ${policyFoundHits}/${policyFoundTotal} ` +
        `(${policyFoundPercent.toFixed(0)}%; ${mode} minimum ${policyBaseline.foundInTop3Percent}%)`
    );
    console.log(
      `Policy correct abstentions: ${policyAbstainHits}/${policyAbstainTotal} ` +
        `(${policyAbstainPercent.toFixed(0)}%; ${mode} minimum ${policyBaseline.abstentionPercent}%)`
    );
    console.log(`Policy threshold: ${policyThreshold} (${modeLabel})`);

    const productBaseline = productEval.minimums[mode];
    console.log(`\nProduct retrieval questions (${productEval.questions.length}):`);
    let productFoundHits = 0;
    let productFoundTotal = 0;
    let productAbstainHits = 0;
    let productAbstainTotal = 0;

    for (const question of productEval.questions) {
      const target = targets.find((t) => t.variant === question.company);
      if (!target) {
        throw new Error(`No company target for ${question.company}`);
      }
      const tenantDb = createTenantDb(target.pool);
      const result = await findProducts(
        embeddingEnv,
        tenantDb,
        { orgId: target.orgId },
        question.question,
        PRODUCT_EVAL_LIMIT
      );

      if (question.expected === "abstain") {
        productAbstainTotal += 1;
        const ok = result.abstained;
        if (ok) productAbstainHits += 1;
        console.log(
          `${ok ? "PASS" : "FAIL"} ${question.id} [${question.company}] product abstain: ` +
            `expected abstain, got ${describeProductResult(result)}`
        );
      } else {
        productFoundTotal += 1;
        const expected = question.expected;
        const ok = result.products
          .slice(0, 3)
          .some((p) => p.product_id === expected.productId);
        if (ok) productFoundHits += 1;
        console.log(
          `${ok ? "PASS" : "FAIL"} ${question.id} [${question.company}] product top-3: ` +
            `expected ${expected.productId}, got ${describeProductResult(result)}`
        );
      }
    }

    const productFoundPercent =
      productFoundTotal > 0 ? (productFoundHits / productFoundTotal) * 100 : 0;
    const productAbstainPercent =
      productAbstainTotal > 0
        ? (productAbstainHits / productAbstainTotal) * 100
        : 0;
    console.log(
      `\nProduct found in top three: ${productFoundHits}/${productFoundTotal} ` +
        `(${productFoundPercent.toFixed(0)}%; ${mode} minimum ${productBaseline.foundInTop3Percent}%)`
    );
    console.log(
      `Product correct abstentions: ${productAbstainHits}/${productAbstainTotal} ` +
        `(${productAbstainPercent.toFixed(0)}%; ${mode} minimum ${productBaseline.abstentionPercent}%)`
    );
    console.log(`Product threshold: ${productThreshold} (${modeLabel})`);

    const failed =
      policyFoundPercent < policyBaseline.foundInTop3Percent ||
      policyAbstainPercent < policyBaseline.abstentionPercent ||
      productFoundPercent < productBaseline.foundInTop3Percent ||
      productAbstainPercent < productBaseline.abstentionPercent;
    if (failed) {
      throw new Error(
        "Retrieval eval fell below its minimums; refusing to pass."
      );
    }
  } finally {
    if (testMode && testPool) {
      await clearTestRows(testPool);
    }
    const pools = new Set<Pool>(targets.map((t) => t.pool));
    if (testPool) pools.add(testPool);
    for (const pool of pools) {
      await pool.end().catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error(
    `eval:retrieval failed: ${err instanceof Error ? err.message : "unknown error"}`
  );
  process.exit(1);
});

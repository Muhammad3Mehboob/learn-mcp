// Embed sales policies and product descriptions with Workers AI bge-m3.
//
//   npm run embed -- --env dev
//   npm run embed -- --env staging
//
// or set STEP18_ENV. The environment is required so owner URLs can never be
// taken from the wrong Neon branch.
//
// Runs in plain Node on your machine and calls Workers AI with an API token
// kept in the git-ignored .env file (or your shell environment):
//
//   WORKERS_AI_API_TOKEN=...
//   CLOUDFLARE_ACCOUNT_ID=...
//
// Name the token WORKERS_AI_API_TOKEN, not CLOUDFLARE_API_TOKEN: `cf` reads
// CLOUDFLARE_API_TOKEN from the environment or .env for deploys too, and the
// embed token should stay separate. This script never reads CLOUDFLARE_API_TOKEN.
//
// It reads owner connection URLs from the git-ignored .env.<env>.tenants file
// by Hyperdrive binding name (HYPERDRIVE and HYPERDRIVE_ENTERPRISE) and checks
// their hosts against the environment's pin in .env.hosts, just like
// `npm run migrate:tenants`. Owner access is needed to update
// products.description_embedding; the connector role keeps products read-only.
//
// Sales policies: each policy is split into one passage per numbered rule,
// embedded with the same model, and stored for every company in that database
// under its own org_id inside a tenant transaction (forced RLS applies).
//
// Product descriptions: every product with a description is embedded and its
// description_embedding updated, so find_products can search by meaning later.
//
// Offline check: EMBEDDER=test uses the deterministic test embedder, needs no
// token or network, and writes test vectors. The real bge-m3 model is the
// default and is what measured runs use.
import { resolve } from "node:path";
import { Pool } from "pg";
import {
  EMBEDDING_MODEL,
  EmbeddingError,
  deterministicTestEmbeddings,
  resolveEmbedderMode,
  validateEmbeddingVector,
  validateEmbeddingVectors,
} from "../src/embeddings";
import { parsePolicyDocument } from "../src/policy-documents";
import { replacePolicyDocument } from "../src/policy-store";
import { createTenantDb } from "../src/tenant";
import { SALES_POLICIES } from "../data/sales-policies";
import {
  STEP_DIR,
  TENANT_BINDINGS,
  assertTenantBindingTarget,
  directNeonUrl,
  fail,
  loadValidatedTenantUrls,
  parseEnvFile,
  requireOperatorEnvironment,
  safeErrorCode,
} from "./operator-env.mjs";

const ENV_PATH = resolve(STEP_DIR, ".env");
const BATCH_SIZE = 32;

const BINDING_POLICIES = [
  { binding: "HYPERDRIVE", variant: "shared" },
  { binding: "HYPERDRIVE_ENTERPRISE", variant: "enterprise" },
] as const;

function loadLocalEnv(): void {
  // Fill missing process.env values from the git-ignored local .env, so an
  // explicit environment variable still wins. Never log these values.
  const fromFile = parseEnvFile(ENV_PATH);
  for (const [key, value] of Object.entries(fromFile)) {
    if (!process.env[key]) process.env[key] = value;
  }
}

type BatchEmbedder = (texts: string[]) => Promise<number[][]>;

async function embedBatchWithWorkersAi(
  token: string,
  accountId: string,
  texts: string[]
): Promise<number[][]> {
  const url =
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}` +
    `/ai/run/${EMBEDDING_MODEL}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: texts }),
    });
  } catch {
    throw new EmbeddingError(
      "Could not reach Workers AI. Check your network connection and try again."
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new EmbeddingError(
      `Workers AI returned a non-JSON response (HTTP ${response.status}).`
    );
  }

  const record =
    payload && typeof payload === "object"
      ? (payload as Record<string, unknown>)
      : {};
  if (!response.ok || record.success === false) {
    const errors = Array.isArray(record.errors) ? record.errors : [];
    const messages = errors
      .map((entry) =>
        entry && typeof entry === "object"
          ? (entry as { message?: unknown }).message
          : undefined
      )
      .filter((message): message is string => typeof message === "string" && message.length > 0);
    throw new EmbeddingError(
      `Workers AI embedding request failed (HTTP ${response.status})` +
        (messages.length > 0 ? `: ${messages.join("; ")}` : ".")
    );
  }

  // The REST response wraps the model output in `result`; the Worker binding
  // returns it directly. Validate both shapes with the shared checker.
  const result = record.result !== undefined ? record.result : payload;
  return validateEmbeddingVectors(result, texts.length);
}

async function embedInBatches(
  embedBatch: BatchEmbedder,
  texts: string[]
): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += BATCH_SIZE) {
    const batch = texts.slice(start, start + BATCH_SIZE);
    const batchVectors = await embedBatch(batch);
    if (batchVectors.length !== batch.length) {
      throw new EmbeddingError(
        `Embedder returned ${batchVectors.length} vector(s) for ${batch.length} input(s).`
      );
    }
    for (let i = 0; i < batchVectors.length; i++) {
      vectors.push(validateEmbeddingVector(batchVectors[i], start + i));
    }
  }
  return vectors;
}

async function main(): Promise<void> {
  loadLocalEnv();

  const { mode: environment, args } = requireOperatorEnvironment(
    process.argv.slice(2)
  );
  if (args.length > 0) {
    throw fail(`Unexpected argument: ${args[0]}`);
  }
  console.log(`Environment: ${environment}`);

  const embedderMode = resolveEmbedderMode();
  let embedBatch: BatchEmbedder;
  if (embedderMode === "test") {
    console.log(
      "Using the deterministic test embedder (EMBEDDER=test). These are not " +
        "bge-m3 vectors; rerun without EMBEDDER=test for measured retrieval."
    );
    embedBatch = async (texts) => {
      const vectors = deterministicTestEmbeddings(texts);
      // Same size/count checks as the real path, so test runs catch mismatches.
      validateEmbeddingVectors({ data: vectors }, texts.length);
      return vectors;
    };
  } else {
    const token = (process.env.WORKERS_AI_API_TOKEN ?? "").trim();
    if (!token) {
      const hint = process.env.CLOUDFLARE_API_TOKEN
        ? " CLOUDFLARE_API_TOKEN is set, but it is deliberately not used here: cf reads that variable for deploys. Use a separate WORKERS_AI_API_TOKEN."
        : "";
      throw fail(
        "WORKERS_AI_API_TOKEN is not set. Put it in the git-ignored .env file " +
          "or your shell environment, then run npm run embed -- --env <environment> again." +
          hint +
          ' For an offline check with test vectors, set EMBEDDER=test.'
      );
    }
    const accountId = (
      process.env.CLOUDFLARE_ACCOUNT_ID ?? process.env.WORKERS_AI_ACCOUNT_ID ?? ""
    ).trim();
    if (!accountId) {
      throw fail(
        "CLOUDFLARE_ACCOUNT_ID is not set. Copy your account ID from `npx cf whoami` " +
          "into the git-ignored .env file or your shell environment."
      );
    }
    embedBatch = (texts) =>
      embedBatchWithWorkersAi(token, accountId, texts);
  }

  const urls = loadValidatedTenantUrls(environment, { allowPooler: true });
  let totalDocuments = 0;
  let totalPassages = 0;
  let totalProducts = 0;

  for (const { binding, variant } of BINDING_POLICIES) {
    const rawUrl = urls[binding];
    if (!rawUrl) {
      throw fail(
        `Missing owner database URL for ${binding} in ${environment}. Add it to git-ignored .env.${environment}.tenants (see DEPLOYMENT.md).`
      );
    }
    const target = assertTenantBindingTarget(environment, binding, rawUrl, {
      allowPooler: true,
    });
    const url = directNeonUrl(target).toString();

    const pool = new Pool({
      connectionString: url,
      connectionTimeoutMillis: 10000,
    });
    pool.on("error", () => {
      // Never log the raw driver error: it can contain connection details.
    });

    try {
      // Find the real companies in this database from their business rows.
      // 'demo-org' is the shared sample data copied by migrations, not a company.
      const orgRows = await pool.query(
        `select distinct org_id from (
           select org_id from public.company_settings
           union
           select org_id from public.products
         ) as orgs
         where org_id <> 'demo-org'
         order by org_id`
      );
      const orgIds = orgRows.rows.map((row) => String(row.org_id));
      if (orgIds.length === 0) {
        const database = TENANT_BINDINGS[binding].database;
        throw fail(
          `No company rows found in ${environment} ${binding} (${database}). Seed a company's ` +
            "sales data with `npm run seed -- --env <environment> <org-id>` first, then run embed again."
        );
      }

      const tenantDb = createTenantDb(pool);

      for (const orgId of orgIds) {
        let orgPassages = 0;
        for (const document of SALES_POLICIES[variant]) {
          const parsed = parsePolicyDocument(document.text);
          if (parsed.passages.length === 0) {
            throw fail(
              `Policy document ${document.documentId} has no rule passages to embed.`
            );
          }
          const vectors = await embedInBatches(
            embedBatch,
            parsed.passages.map((passage) => passage.content)
          );
          const embedded = {
            documentId: document.documentId,
            title: document.title,
            passages: parsed.passages.map((passage, index) => ({
              line: passage.line,
              content: passage.content,
              embedding: vectors[index]!,
            })),
          };
          await tenantDb.forTenant({ orgId }, async (tx) => {
            await replacePolicyDocument(tx, orgId, embedded);
          });
          orgPassages += embedded.passages.length;
          totalDocuments += 1;
        }

        const productRows = await tenantDb.forTenant({ orgId }, (tx) =>
          tx.query(
            `select product_id, description
             from public.products
             where org_id = $1 and description is not null
             order by product_id`,
            [orgId]
          )
        );
        const products = productRows.rows as Array<{
          product_id: string;
          description: string;
        }>;
        let orgProducts = 0;
        if (products.length > 0) {
          const vectors = await embedInBatches(
            embedBatch,
            products.map((product) => product.description)
          );
          await tenantDb.forTenant({ orgId }, async (tx) => {
            for (let i = 0; i < products.length; i++) {
              const product = products[i]!;
              const vector = validateEmbeddingVector(vectors[i], i);
              await tx.query(
                `update public.products
                 set description_embedding = $1::vector
                 where org_id = $2 and product_id = $3`,
                [JSON.stringify(vector), orgId, product.product_id]
              );
              orgProducts += 1;
            }
          });
          totalProducts += orgProducts;
        }

        totalPassages += orgPassages;
        console.log(
          `[${binding}] company ${orgId}: ${SALES_POLICIES[variant].length} policy documents ` +
            `(${orgPassages} passages), ${orgProducts} product descriptions embedded`
        );
      }
    } finally {
      await pool.end();
    }
  }

  console.log(
    `embed complete for ${environment}: ${totalDocuments} policy documents, ` +
      `${totalPassages} passages, ${totalProducts} product descriptions`
  );
}

main().catch((err) => {
  // Keep connection strings, tokens and raw driver errors out of the logs.
  const detail =
    err instanceof EmbeddingError ? err.message : safeErrorCode(err);
  console.error(`embed failed: ${detail}`);
  process.exit(1);
});

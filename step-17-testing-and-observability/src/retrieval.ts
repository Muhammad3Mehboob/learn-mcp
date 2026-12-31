// ============================================================================
// Retrieval: policies and products by meaning, scoped to one company
// ============================================================================
// Every search embeds the question with the same model used for the stored
// passages (bge-m3, 1,024 dimensions), then finds the nearest vectors inside a
// tenant transaction. The company comes only from the verified tenant context
// (never from tool input), and every query filters by org_id as well as being
// protected by forced row-level security: one company's search can never
// return another company's passage.
//
// A passage above the similarity threshold is cited with its document and
// 1-based source line. If nothing is close enough the search abstains instead
// of offering the closest wrong rule.

import {
  embed,
  resolveEmbedderMode,
  type EmbeddingEnvironment,
} from "./embeddings";
import { parsePolicyDocument } from "./policy-documents";
import { replacePolicyDocument } from "./policy-store";
import { SafeToolError } from "./safety";
import type { TenantDb, TenantScope } from "./tenant";

export const POLICY_SEARCH_LIMIT = 3;
export const POLICY_MIN_SIMILARITY = 0.5;
export const TEST_POLICY_MIN_SIMILARITY = 0.12;

export const PRODUCT_SEARCH_DEFAULT_LIMIT = 5;
export const PRODUCT_SEARCH_MAX_LIMIT = 10;
export const PRODUCT_MIN_SIMILARITY = 0.5;
export const TEST_PRODUCT_MIN_SIMILARITY = 0.12;

export const MAX_QUESTION_CHARS = 1000;
export const MAX_POLICY_DOCUMENT_CHARS = 20_000;
export const MAX_POLICY_PASSAGES = 200;
export const MAX_PASSAGE_CHARS = 2000;
const EMBED_BATCH_SIZE = 32;

export type RetrievalKind = "policy" | "product";

/**
 * The threshold depends on the embedder in use: bge-m3 similarities are
 * cosine similarities in its own space, while the deterministic test embedder
 * has a different scale. Measured runs use bge-m3; CI uses the test embedder
 * with its own measured threshold.
 */
export function minSimilarityFor(
  env: EmbeddingEnvironment,
  kind: RetrievalKind
): number {
  const mode = resolveEmbedderMode(env);
  if (kind === "policy") {
    return mode === "test"
      ? TEST_POLICY_MIN_SIMILARITY
      : POLICY_MIN_SIMILARITY;
  }
  return mode === "test"
    ? TEST_PRODUCT_MIN_SIMILARITY
    : PRODUCT_MIN_SIMILARITY;
}

function similarityFromDistance(distance: unknown): number {
  const value = Number(distance);
  if (!Number.isFinite(value)) {
    throw new Error("Database returned an invalid vector distance");
  }
  const similarity = 1 - value;
  const clamped = Math.max(-1, Math.min(1, similarity));
  return Math.round(clamped * 1_000_000) / 1_000_000;
}

export interface PolicyCitation {
  document_id: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
}

export interface PolicySearchResult {
  passages: PolicyCitation[];
  abstained: boolean;
  threshold: number;
}

/**
 * Search the company's policy passages by meaning. Below the threshold the
 * result abstains with no passages so the model says the policies don't cover
 * the question instead of citing the nearest wrong rule.
 */
export async function searchSalesPolicy(
  embeddingEnv: EmbeddingEnvironment,
  tenantDb: TenantDb,
  tenant: TenantScope,
  question: string,
  options: { threshold?: number } = {}
): Promise<PolicySearchResult> {
  const cleaned = question.trim();
  if (!cleaned) {
    throw new SafeToolError("Ask a non-empty policy question.");
  }
  if (cleaned.length > MAX_QUESTION_CHARS) {
    throw new SafeToolError(
      `That question is too long. Keep policy questions under ${MAX_QUESTION_CHARS} characters.`
    );
  }
  const threshold =
    options.threshold ?? minSimilarityFor(embeddingEnv, "policy");
  if (!Number.isFinite(threshold) || threshold < -1 || threshold > 1) {
    throw new Error("A similarity threshold must be between -1 and 1");
  }

  const vector = await embed(embeddingEnv, cleaned);

  const rows = await tenantDb.forTenant(tenant, async (tx) => {
    const res = await tx.query(
      `select p.document_id, d.title, p.line, p.content,
              (p.embedding <=> $2::vector) as distance
       from public.policy_passages p
       join public.policy_documents d
         on d.org_id = p.org_id
        and d.document_id = p.document_id
       where p.org_id = $1
       order by p.embedding <=> $2::vector
       limit $3`,
      [tenant.orgId, JSON.stringify(vector), POLICY_SEARCH_LIMIT]
    );
    return res.rows as Array<{
      document_id: string;
      title: string;
      line: number;
      content: string;
      distance: unknown;
    }>;
  });

  const passages: PolicyCitation[] = rows
    .map((row) => ({
      document_id: String(row.document_id),
      title: String(row.title),
      line: Number(row.line),
      content: String(row.content),
      similarity: similarityFromDistance(row.distance),
    }))
    .filter((passage) => passage.similarity >= threshold);

  return {
    passages,
    abstained: passages.length === 0,
    threshold,
  };
}

export interface ProductMatch {
  product_id: string;
  name: string;
  sku: string;
  category: string;
  price_cents: number;
  description: string;
  similarity: number;
  // Hybrid search: exact word matches (SKUs, names, codes) beside semantic
  // matches, so a product code that embeddings blur still comes back first.
  // "browse" lists the catalog when the user asks to see their products.
  match: "words" | "meaning" | "both" | "browse";
}

// A general request to see the catalog ("show me my products", "all products",
// "list products") has no product meaning to embed. Without this check the
// embedding similarity can fall just below the threshold and the tool
// abstains even though the company has products.
function isCatalogBrowseQuery(query: string): boolean {
  const cleaned = query.trim().replace(/\s+/g, " ");
  return (
    /^(?:(?:please\s+)?(?:show|list|browse|view|get|display|see|check)\s+)?(?:me\s+|us\s+)?(?:(?:all|my|our|the|entire|full|available|company|company's)\s+)*(?:products?|items?|catalog(?:ue)?|inventory|product\s+(?:catalog(?:ue)?|list)|products?\s+list)(?:\s+(?:list|please))?(?:\s+(?:in|for)\s+(?:my|our|the)\s+(?:company|catalog(?:ue)?))?[?.!]*$/i.test(
      cleaned
    ) ||
    /^(?:what\s+)?(?:products?|items?)\s+(?:do\s+(?:we|you)\s+(?:sell|have|offer)|are\s+(?:there|available))[?.!]*$/i.test(
      cleaned
    )
  );
}

export interface ProductSearchResult {
  products: ProductMatch[];
  abstained: boolean;
  threshold: number;
}

/**
 * Find products by meaning from their descriptions ("something for keeping
 * vaccines cold") combined with search by words for codes and SKUs ("SKU-HUB-07").
 * Scoped to the company. Word matches rank first; meaning matches must clear
 * the similarity threshold. Below the threshold with no word match it returns
 * no products so the model says the catalog has nothing close.
 */
export async function findProducts(
  embeddingEnv: EmbeddingEnvironment,
  tenantDb: TenantDb,
  tenant: TenantScope,
  query: string,
  limit: number = PRODUCT_SEARCH_DEFAULT_LIMIT,
  options: { threshold?: number } = {}
): Promise<ProductSearchResult> {
  const cleaned = query.trim();
  if (!cleaned) {
    throw new SafeToolError("Provide a non-empty product search.");
  }
  if (cleaned.length > MAX_QUESTION_CHARS) {
    throw new SafeToolError(
      `That search is too long. Keep product searches under ${MAX_QUESTION_CHARS} characters.`
    );
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > PRODUCT_SEARCH_MAX_LIMIT) {
    throw new SafeToolError(
      `limit must be a whole number from 1 to ${PRODUCT_SEARCH_MAX_LIMIT}.`
    );
  }
  const threshold =
    options.threshold ?? minSimilarityFor(embeddingEnv, "product");
  if (!Number.isFinite(threshold) || threshold < -1 || threshold > 1) {
    throw new Error("A similarity threshold must be between -1 and 1");
  }

  if (isCatalogBrowseQuery(cleaned)) {
    const rows = await tenantDb.forTenant(tenant, async (tx) => {
      const res = await tx.query(
        `select p.product_id, p.name, p.sku, p.price_cents,
                c.name as category, coalesce(p.description, '') as description
         from public.products p
         join public.categories c
           on c.org_id = p.org_id
          and c.category_id = p.category_id
         where p.org_id = $1
         order by p.product_id
         limit $2`,
        [tenant.orgId, limit]
      );
      return res.rows as Array<{
        product_id: string;
        name: string;
        sku: string;
        price_cents: number;
        category: string;
        description: string;
      }>;
    });
    const products: ProductMatch[] = rows.map((row) => ({
      product_id: String(row.product_id),
      name: String(row.name),
      sku: String(row.sku),
      category: String(row.category),
      price_cents: Number(row.price_cents),
      description: String(row.description),
      similarity: 0,
      match: "browse",
    }));
    return {
      products,
      abstained: products.length === 0,
      threshold,
    };
  }

  const vector = await embed(embeddingEnv, cleaned);

  type ProductRow = {
    product_id: string;
    name: string;
    sku: string;
    price_cents: number;
    category: string;
    description: string;
    distance: unknown;
  };

  const { semanticRows, wordRows } = await tenantDb.forTenant(
    tenant,
    async (tx) => {
      const semantic = await tx.query(
        `select p.product_id, p.name, p.sku, p.price_cents,
                c.name as category, p.description,
                (p.description_embedding <=> $2::vector) as distance
         from public.products p
         join public.categories c
           on c.org_id = p.org_id
          and c.category_id = p.category_id
         where p.org_id = $1
           and p.description_embedding is not null
           and p.description is not null
         order by p.description_embedding <=> $2::vector
         limit $3`,
        [tenant.orgId, JSON.stringify(vector), limit]
      );
      // Search by words beside search by meaning: codes and SKUs that an
      // embedding blurs or ranks below the threshold are found lexically.
      const words = await tx.query(
        `select product_id, name, sku, price_cents, category, description, distance
         from (
           select p.product_id, p.name, p.sku, p.price_cents,
                  c.name as category, p.description,
                  (p.description_embedding <=> $2::vector) as distance,
                  ts_rank_cd(
                    to_tsvector('english',
                      coalesce(p.sku, '') || ' ' || p.name || ' ' || coalesce(p.description, '')),
                    websearch_to_tsquery('english', $4)
                  ) as word_rank
           from public.products p
           join public.categories c
             on c.org_id = p.org_id
            and c.category_id = p.category_id
           where p.org_id = $1
             and p.description_embedding is not null
             and p.description is not null
             and to_tsvector('english',
                   coalesce(p.sku, '') || ' ' || p.name || ' ' || coalesce(p.description, ''))
                 @@ websearch_to_tsquery('english', $4)
         ) as lexical
         order by word_rank desc, distance, product_id
         limit $3`,
        [tenant.orgId, JSON.stringify(vector), limit, cleaned]
      );
      return {
        semanticRows: semantic.rows as ProductRow[],
        wordRows: words.rows as ProductRow[],
      };
    }
  );

  const toMatch = (row: ProductRow): ProductMatch => ({
    product_id: String(row.product_id),
    name: String(row.name),
    sku: String(row.sku),
    category: String(row.category),
    price_cents: Number(row.price_cents),
    description: String(row.description),
    similarity: similarityFromDistance(row.distance),
    match: "meaning",
  });

  const semanticMatches = semanticRows
    .map(toMatch)
    .filter((product) => product.similarity >= threshold);

  const products: ProductMatch[] = [];
  const seen = new Set<string>();
  for (const row of wordRows) {
    const lexical = toMatch(row);
    const semantic = semanticMatches.find(
      (product) => product.product_id === lexical.product_id
    );
    products.push({
      ...lexical,
      match: semantic ? "both" : "words",
    });
    seen.add(lexical.product_id);
  }
  for (const semantic of semanticMatches) {
    if (seen.has(semantic.product_id)) continue;
    products.push(semantic);
    seen.add(semantic.product_id);
  }

  const limited = products.slice(0, limit);
  return {
    products: limited,
    abstained: limited.length === 0,
    threshold,
  };
}

export interface AddPolicyDocumentResult {
  document_id: string;
  title: string;
  passages: number;
}

function validateDocumentId(documentId: string): string {
  const cleaned = documentId.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(cleaned)) {
    throw new SafeToolError(
      "document_id must be 1 to 64 lowercase letters, numbers, hyphens or underscores, " +
        "for example 'returns' or 'warranty_policy'."
    );
  }
  return cleaned;
}

/**
 * Split a policy document into one passage per numbered rule, embed every
 * passage with the AI binding (or the test embedder when EMBEDDER=test), and
 * replace the previous version of that document for the company in one
 * tenant transaction. A document that is too large is refused before any
 * embedding call or database write.
 */
export async function addPolicyDocument(
  embeddingEnv: EmbeddingEnvironment,
  tenantDb: TenantDb,
  tenant: TenantScope,
  input: { documentId: string; title?: string; text: string }
): Promise<AddPolicyDocumentResult> {
  const documentId = validateDocumentId(input.documentId);

  if (typeof input.text !== "string" || input.text.trim().length === 0) {
    throw new SafeToolError("The policy document text is empty.");
  }
  if (input.text.length > MAX_POLICY_DOCUMENT_CHARS) {
    throw new SafeToolError(
      `That policy document is too large (${input.text.length} characters). ` +
        `The maximum is ${MAX_POLICY_DOCUMENT_CHARS} characters; split it into smaller documents.`
    );
  }

  const parsed = parsePolicyDocument(input.text);
  if (parsed.passages.length === 0) {
    throw new SafeToolError(
      "The policy document has no rules to store. Write one numbered rule per line."
    );
  }
  if (parsed.passages.length > MAX_POLICY_PASSAGES) {
    throw new SafeToolError(
      `That policy document has too many rules (${parsed.passages.length}). ` +
        `The maximum is ${MAX_POLICY_PASSAGES}; split it into smaller documents.`
    );
  }
  for (const passage of parsed.passages) {
    if (passage.content.length > MAX_PASSAGE_CHARS) {
      throw new SafeToolError(
        `The rule on line ${passage.line} is too long (${passage.content.length} characters). ` +
          `Keep each rule under ${MAX_PASSAGE_CHARS} characters.`
      );
    }
  }

  const title = (input.title ?? parsed.title ?? "").trim();
  if (!title) {
    throw new SafeToolError(
      "Provide a title, or start the document with a markdown heading such as '# Returns Policy'."
    );
  }
  if (title.length > 120) {
    throw new SafeToolError("The document title must be 120 characters or fewer.");
  }

  const contents = parsed.passages.map((passage) => passage.content);
  const vectors: number[][] = [];
  for (let start = 0; start < contents.length; start += EMBED_BATCH_SIZE) {
    const batch = contents.slice(start, start + EMBED_BATCH_SIZE);
    const batchVectors = await embed(embeddingEnv, batch);
    vectors.push(...batchVectors);
  }
  if (vectors.length !== parsed.passages.length) {
    throw new Error("Embedding returned the wrong number of vectors");
  }

  await tenantDb.forTenant(tenant, (tx) =>
    replacePolicyDocument(tx, tenant.orgId, {
      documentId,
      title,
      passages: parsed.passages.map((passage, index) => ({
        line: passage.line,
        content: passage.content,
        embedding: vectors[index]!,
      })),
    })
  );

  return {
    document_id: documentId,
    title,
    passages: parsed.passages.length,
  };
}

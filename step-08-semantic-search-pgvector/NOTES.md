Live MCP URL: https://learn-mcp-step-08.mehboobmuhammad125.workers.dev/mcp

## Step 8 evidence (semantic search / pgvector)

- Tools added: `search_sales_policy` (read-only, top 3 cited passages or `abstained: true`), `find_products` (read-only, hybrid meaning + word/SKU search, company-scoped), `add_policy_document` (admin-only, one passage per numbered rule, embed + replace in one transaction).
- Tenant isolation: every search runs inside `tenantDb.forTenant(...)` with the company from the verified token, queries filter by `org_id`, and RLS is forced on `policy_documents`/`policy_passages`. Cross-tenant tests prove one company's search never returns another company's passage/product.
- Embeddings: `@cf/baai/bge-m3`, 1,024 dimensions, validated at runtime. Deterministic test embedder (`EMBEDDER=test`) for unit tests/CI; real Workers AI for deploy/eval.
- Retrieval eval (`evals/retrieval.json`, 12 questions: 6 per company, 5 answerable + 1 off-topic):
  - Real model (`@cf/baai/bge-m3`, production data): found-in-top-three 10/10 (100%), correct abstentions 2/2 (100%), threshold 0.5.
  - Test embedder (CI mode, `npm run eval:retrieval:ci` on test DB): found-in-top-three 10/10 (100%), correct abstentions 2/2 (100%), threshold 0.12.
- Threshold choice: real bge-m3 on-topic top similarities were ~0.58–0.85; off-topic queries were ~0.28–0.39 (max 0.392 for "How do I keep vaccines cold during shipping?" against enterprise policies). Threshold 0.5 keeps a clear gap. Test embedder uses a lower calibrated threshold (0.12) because its lexical similarity scale is different.
- Hybrid search decision (prompt 7): tried three product-code questions (`Do you have SKU-HUB-07?`, `SKU-STAND-06`, `What is SKU-CHAIR-10?`). Pure meaning search ranked the right product top-1 but with modest similarity (0.436–0.511), near the abstain boundary. Word search (`websearch_to_tsquery` over SKU/name/description) found exact SKU/code matches reliably, so `find_products` uses hybrid search (word matches first, then semantic matches above threshold). The question set showed this helps for code/SKU lookups.
- EXPLAIN (prompt 8, production Neon, 8 policy passages / 11 products with embeddings, pgvector 0.8.7):
  - Before/after adding HNSW indexes: planner still chose seq/bitmap scan + top-N heapsort at this size (8–11 rows). With seq/bitmap disabled it used the `org_id` primary-key index, not HNSW. The HNSW indexes exist (`policy_passages_embedding_hnsw`, `products_description_embedding_hnsw`, `vector_cosine_ops`) and are ready for scale.
  - When HNSW matters: when a company has many passages/products (thousands+), scanning every row per query becomes slow; HNSW gives approximate nearest-neighbour search with much less work, trading a little recall for speed (tunable via `m`/`ef_construction` and query-time `ef_search`).
- Cost/storage estimate (per 1,000 passages, bge-m3 1024 dims): vector payload is ~4 KB each (4 bytes * 1024 dims + row overhead) so ~4 MB per 1,000 vectors before index overhead; HNSW adds extra graph storage. Workers AI bge-m3 is $0.012 per M input tokens (1,075 neurons/M input tokens, free allocation 10,000 neurons/day); 1,000 short passages (~30 tokens each) ≈ 30k tokens ≈ $0.00036 to embed once, plus one small query embedding per search.

## What I learned

I learned that the production orgs with data have all 8 policy passages and 11 product descriptions with bge-m3 vectors, and that the retrieval eval passes 10/10 found-in-top-3 and 2/2 abstentions for both the real model and the test embedder.

## What was hard and how I got past it

I got past the wrong chat answers by checking the data first: the signed-in company had no vectors, so those searches correctly returned nothing; running the same four questions through the eval pipeline showed prod-7, prod-8 and discount citations.

## What I will learn next on my own

I will learn next that no D1 account belongs to the data org ids, so to sign in as a company with data I need an account in that org, and add_policy_document works for a fresh sign-up.

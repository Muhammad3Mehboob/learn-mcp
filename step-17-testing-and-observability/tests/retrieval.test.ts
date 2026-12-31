import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Pool } from "pg";
import {
  deterministicTestEmbedding,
  type EmbeddingEnvironment,
} from "../src/embeddings";
import {
  addPolicyDocument,
  findProducts,
  searchSalesPolicy,
} from "../src/retrieval";
import { createTenantDb } from "../src/tenant";
import { CONTEXT_A, callTool } from "./tenancy/fixtures";
const hasTestDb = Boolean(process.env.TEST_DATABASE_URL && process.env.TEST_CONNECTOR_DATABASE_URL);


// Retrieval integration tests against the throwaway step-16-test branch.
// The connector role reads and writes under forced RLS, so every search runs
// exactly as the deployed tool does. The deterministic test embedder keeps the
// suite offline.

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const TEST_CONNECTOR_DATABASE_URL = process.env.TEST_CONNECTOR_DATABASE_URL;


const ORG_A = "org-search-a";
const ORG_B = "org-search-b";
const CONTEXT_SEARCH_A = { ...CONTEXT_A, orgId: ORG_A, role: "admin" as const };
const CONTEXT_SEARCH_A_MEMBER = { ...CONTEXT_A, orgId: ORG_A, role: "member" as const };
const CONTEXT_SEARCH_B = { ...CONTEXT_A, orgId: ORG_B, role: "admin" as const };

const TEST_ENV: EmbeddingEnvironment = { EMBEDDER: "test" };

let ownerPool: Pool;
let connectorPool: Pool;

const POLICY_A = [
  "# Discount Policy",
  "1. Company A may offer up to 15% off the list price without approval.",
  "2. Discounts above 15% need written approval from a manager.",
].join("\n");

const POLICY_B = [
  "# Discount Policy",
  "1. Company B may offer up to 10% off the list price without approval.",
  "2. Discounts above 10% need written approval from a regional director.",
].join("\n");

beforeAll(async () => {
  if (!hasTestDb) return;
  ownerPool = new Pool({
    connectionString: TEST_DATABASE_URL,
    idleTimeoutMillis: 0,
  });
  connectorPool = new Pool({
    connectionString: TEST_CONNECTOR_DATABASE_URL,
    idleTimeoutMillis: 0,
  });
  ownerPool.on("error", () => {});
  connectorPool.on("error", () => {});

  const role = await connectorPool.query(
    "select rolbypassrls from pg_roles where rolname = current_user"
  );
  if (role.rows[0]?.rolbypassrls !== false) {
    throw new Error("retrieval tests must run as learn_mcp_connector");
  }

  await ownerPool.query(
    "delete from public.policy_documents where org_id in ($1, $2)",
    [ORG_A, ORG_B]
  );
  await ownerPool.query(
    "delete from public.products where org_id in ($1, $2)",
    [ORG_A, ORG_B]
  );
  await ownerPool.query(
    "delete from public.categories where org_id in ($1, $2)",
    [ORG_A, ORG_B]
  );

  await ownerPool.query(
    `insert into public.categories (org_id, category_id, name) values
       ($1, 'cat-search-a', 'Cameras'),
       ($2, 'cat-search-b', 'Cold Storage')`,
    [ORG_A, ORG_B]
  );
  const webcamDescription =
    "A 1080p webcam for video calls and remote meetings.";
  const coldBoxDescription =
    "A cold storage box that keeps vaccines cold during shipping.";
  await ownerPool.query(
    `insert into public.products
       (org_id, product_id, category_id, name, sku, price_cents,
        description, description_embedding)
     values
       ($1, 'prod-search-a1', 'cat-search-a', 'Webcam 1080p', 'SEARCH-A-WEB',
        4500, $2, $3::vector),
       ($4, 'prod-search-b1', 'cat-search-b', 'Vaccine Cold Box', 'SEARCH-B-COLD',
        8900, $5, $6::vector)`,
    [
      ORG_A,
      webcamDescription,
      JSON.stringify(deterministicTestEmbedding(webcamDescription)),
      ORG_B,
      coldBoxDescription,
      JSON.stringify(deterministicTestEmbedding(coldBoxDescription)),
    ]
  );

  const tenantDb = createTenantDb(connectorPool);
  await addPolicyDocument(TEST_ENV, tenantDb, { orgId: ORG_A }, {
    documentId: "discounts",
    text: POLICY_A,
  });
  await addPolicyDocument(TEST_ENV, tenantDb, { orgId: ORG_B }, {
    documentId: "discounts",
    text: POLICY_B,
  });
});

afterAll(async () => {
  if (!hasTestDb) return;
  await ownerPool.query(
    "delete from public.policy_documents where org_id in ($1, $2)",
    [ORG_A, ORG_B]
  );
  await ownerPool.query(
    "delete from public.products where org_id in ($1, $2)",
    [ORG_A, ORG_B]
  );
  await ownerPool.query(
    "delete from public.categories where org_id in ($1, $2)",
    [ORG_A, ORG_B]
  );
  await ownerPool.end();
  await connectorPool.end();
});

describe.skipIf(!hasTestDb)("searchSalesPolicy", () => {
  it.skipIf(!hasTestDb)("returns cited passages with document, line and similarity", async () => {
    const tenantDb = createTenantDb(connectorPool);
    const result = await searchSalesPolicy(
      TEST_ENV,
      tenantDb,
      { orgId: ORG_A },
      "Can a sales rep offer 15% off without approval?"
    );

    expect(result.abstained).toBe(false);
    expect(result.passages.length).toBeGreaterThan(0);
    expect(result.passages.length).toBeLessThanOrEqual(3);
    expect(result.passages[0]).toMatchObject({
      document_id: "discounts",
      title: "Discount Policy",
      line: 2,
      content: "Company A may offer up to 15% off the list price without approval.",
    });
    expect(result.passages[0]!.similarity).toBeGreaterThan(result.threshold);
  });

  it.skipIf(!hasTestDb)("abstains with no passages when nothing is close enough", async () => {
    const tenantDb = createTenantDb(connectorPool);
    const result = await searchSalesPolicy(
      TEST_ENV,
      tenantDb,
      { orgId: ORG_A },
      "How do I keep vaccines cold during shipping?"
    );
    expect(result).toEqual({
      passages: [],
      abstained: true,
      threshold: expect.any(Number),
    });
  });

  it.skipIf(!hasTestDb)("never returns another company's passage when A searches B's policy wording", async () => {
    const tenantDb = createTenantDb(connectorPool);
    const result = await searchSalesPolicy(
      TEST_ENV,
      tenantDb,
      { orgId: ORG_A },
      "regional director approval for discounts above 10% at Company B"
    );
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("Company B");
    expect(serialized).not.toContain("regional director");
    expect(serialized).not.toContain("10%");
    for (const passage of result.passages) {
      expect(passage.document_id).toBe("discounts");
      // Every passage returned belongs to A's own policy, never B's.
      expect(["Company A may offer up to 15% off the list price without approval.",
        "Discounts above 15% need written approval from a manager.",
      ]).toContain(passage.content);
    }

    // B's own search does find B's rule, so the isolation is not an empty table.
    const own = await searchSalesPolicy(
      TEST_ENV,
      tenantDb,
      { orgId: ORG_B },
      "Who approves discounts above 10%?"
    );
    expect(own.passages[0]).toMatchObject({
      document_id: "discounts",
      line: 3,
      content:
        "Discounts above 10% need written approval from a regional director.",
    });
  });

  it.skipIf(!hasTestDb)("rejects an empty question with a clear message", async () => {
    const tenantDb = createTenantDb(connectorPool);
    await expect(
      searchSalesPolicy(TEST_ENV, tenantDb, { orgId: ORG_A }, "   ")
    ).rejects.toThrow(/non-empty policy question/);
  });
});

describe.skipIf(!hasTestDb)("findProducts", () => {
  it.skipIf(!hasTestDb)("finds a product by meaning from its description and cites it", async () => {
    const tenantDb = createTenantDb(connectorPool);
    const result = await findProducts(
      TEST_ENV,
      tenantDb,
      { orgId: ORG_A },
      "a webcam for video calls"
    );
    expect(result.abstained).toBe(false);
    expect(result.products[0]).toMatchObject({
      product_id: "prod-search-a1",
      name: "Webcam 1080p",
      category: "Cameras",
      price_cents: 4500,
    });
    expect(result.products[0]!.similarity).toBeGreaterThan(result.threshold);
  });

  it.skipIf(!hasTestDb)("abstains instead of returning another company's matching product", async () => {
    const tenantDb = createTenantDb(connectorPool);
    // Company B has a vaccine cold box; company A does not.
    const forA = await findProducts(
      TEST_ENV,
      tenantDb,
      { orgId: ORG_A },
      "something to keep vaccines cold during shipping"
    );
    expect(forA.abstained).toBe(true);
    expect(forA.products).toEqual([]);
    expect(JSON.stringify(forA)).not.toContain("Vaccine Cold Box");

    const forB = await findProducts(
      TEST_ENV,
      tenantDb,
      { orgId: ORG_B },
      "something to keep vaccines cold during shipping"
    );
    expect(forB.abstained).toBe(false);
    expect(forB.products[0]).toMatchObject({
      product_id: "prod-search-b1",
      name: "Vaccine Cold Box",
    });
  });

  it.skipIf(!hasTestDb)("abstains below the similarity threshold when no words match", async () => {
    const tenantDb = createTenantDb(connectorPool);
    const result = await findProducts(
      TEST_ENV,
      tenantDb,
      { orgId: ORG_A },
      "something to keep vaccines cold during shipping",
      1,
      { threshold: 0.99 }
    );
    expect(result.abstained).toBe(true);
    expect(result.products).toEqual([]);
  });

  it.skipIf(!hasTestDb)("finds a product by exact SKU words even below the similarity threshold, scoped to its company", async () => {
    const tenantDb = createTenantDb(connectorPool);
    const result = await findProducts(
      TEST_ENV,
      tenantDb,
      { orgId: ORG_A },
      "Do you have SEARCH-A-WEB?",
      5,
      { threshold: 0.99 }
    );
    expect(result.abstained).toBe(false);
    expect(result.products[0]).toMatchObject({
      product_id: "prod-search-a1",
      sku: "SEARCH-A-WEB",
      match: "words",
    });

    // Company B searching for A's SKU gets nothing: words are tenant-scoped too.
    const forB = await findProducts(
      TEST_ENV,
      tenantDb,
      { orgId: ORG_B },
      "Do you have SEARCH-A-WEB?",
      5,
      { threshold: 0.99 }
    );
    expect(forB.abstained).toBe(true);
    expect(forB.products).toEqual([]);
  });
});

describe.skipIf(!hasTestDb)("retrieval MCP tools", () => {
  it.skipIf(!hasTestDb)("search_sales_policy returns citations or abstains over MCP", async () => {
    const ans = await callTool(
      CONTEXT_SEARCH_A,
      "search_sales_policy",
      { question: "Can a sales rep offer 15% off without approval?" },
      { pool: connectorPool }
    );
    expect(ans.error).toBeUndefined();
    expect(ans.result?.isError).toBeFalsy();
    expect(ans.result?.structuredContent).toMatchObject({
      abstained: false,
      cacheScope: "private",
    });
    expect(ans.result?.structuredContent.passages[0]).toMatchObject({
      document_id: "discounts",
      line: 2,
    });
    expect(ans.result?.content[0].text).toContain("discounts");
    expect(ans.result?.content[0].text).toContain("line 2");

    const abstained = await callTool(
      CONTEXT_SEARCH_A,
      "search_sales_policy",
      { question: "How do I keep vaccines cold during shipping?" },
      { pool: connectorPool }
    );
    expect(abstained.result?.isError).toBeFalsy();
    expect(abstained.result?.structuredContent).toMatchObject({
      abstained: true,
      passages: [],
      cacheScope: "private",
    });
    expect(abstained.result?.content[0].text).toMatch(/policies don't cover/i);
  });

  it.skipIf(!hasTestDb)("find_products returns catalog matches over MCP and never B's product to A", async () => {
    const ans = await callTool(
      CONTEXT_SEARCH_A,
      "find_products",
      { query: "a webcam for video calls" },
      { pool: connectorPool }
    );
    expect(ans.result?.isError).toBeFalsy();
    expect(ans.result?.structuredContent.products[0]?.product_id).toBe(
      "prod-search-a1"
    );

    const noLeak = await callTool(
      CONTEXT_SEARCH_A,
      "find_products",
      { query: "something to keep vaccines cold during shipping" },
      { pool: connectorPool }
    );
    expect(noLeak.result?.isError).toBeFalsy();
    expect(noLeak.result?.structuredContent.abstained).toBe(true);
    expect(JSON.stringify(noLeak.result)).not.toContain("Vaccine Cold Box");

    const ownB = await callTool(
      CONTEXT_SEARCH_B,
      "find_products",
      { query: "something to keep vaccines cold during shipping" },
      { pool: connectorPool }
    );
    expect(ownB.result?.structuredContent.products[0]?.product_id).toBe(
      "prod-search-b1"
    );
  });

  it.skipIf(!hasTestDb)("add_policy_document refuses members with a clear error and writes nothing", async () => {
    const before = await ownerPool.query(
      "select count(*)::int as n from public.policy_documents where org_id = $1",
      [ORG_A]
    );
    const res = await callTool(
      CONTEXT_SEARCH_A_MEMBER,
      "add_policy_document",
      {
        document_id: "warranty",
        text: "# Warranty Policy\n1. Members cannot add this rule.",
      },
      { pool: connectorPool }
    );
    expect(res.result?.isError).toBe(true);
    expect(res.result?.content[0].text).toMatch(/Forbidden/i);
    const after = await ownerPool.query(
      "select count(*)::int as n from public.policy_documents where org_id = $1",
      [ORG_A]
    );
    expect(after.rows[0]!.n).toBe(before.rows[0]!.n);
  });

  it.skipIf(!hasTestDb)("add_policy_document lets an admin add and replace a document in one transaction", async () => {
    const added = await callTool(
      CONTEXT_SEARCH_A,
      "add_policy_document",
      {
        document_id: "warranty",
        text: [
          "# Warranty Policy",
          "1. Products carry a 12-month warranty.",
          "2. Warranty claims need the original invoice.",
        ].join("\n"),
      },
      { pool: connectorPool }
    );
    expect(added.result?.isError).toBeFalsy();
    expect(added.result?.structuredContent).toMatchObject({
      document_id: "warranty",
      title: "Warranty Policy",
      passages: 2,
      replaced: true,
    });

    const found = await callTool(
      CONTEXT_SEARCH_A,
      "search_sales_policy",
      { question: "How long is the warranty?" },
      { pool: connectorPool }
    );
    expect(found.result?.structuredContent.passages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          document_id: "warranty",
          line: 2,
          content: "Products carry a 12-month warranty.",
        }),
      ])
    );

    const replaced = await callTool(
      CONTEXT_SEARCH_A,
      "add_policy_document",
      {
        document_id: "warranty",
        title: "Warranty Policy v2",
        text: "# Warranty Policy\n1. Products carry a 24-month warranty.",
      },
      { pool: connectorPool }
    );
    expect(replaced.result?.isError).toBeFalsy();
    expect(replaced.result?.structuredContent).toMatchObject({
      title: "Warranty Policy v2",
      passages: 1,
    });

    const rows = await ownerPool.query(
      `select count(*)::int as n, max(d.title) as title
       from public.policy_documents d
       join public.policy_passages p
         on p.org_id = d.org_id and p.document_id = d.document_id
       where d.org_id = $1 and d.document_id = 'warranty'`,
      [ORG_A]
    );
    expect(rows.rows[0]).toEqual({ n: 1, title: "Warranty Policy v2" });

    const afterReplace = await callTool(
      CONTEXT_SEARCH_A,
      "search_sales_policy",
      { question: "How long is the warranty?" },
      { pool: connectorPool }
    );
    expect(afterReplace.result?.structuredContent.passages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          document_id: "warranty",
          line: 2,
          content: "Products carry a 24-month warranty.",
        }),
      ])
    );
    expect(JSON.stringify(afterReplace.result)).not.toContain("12-month");
  });

  it.skipIf(!hasTestDb)("add_policy_document refuses a document that is too large and keeps the old version", async () => {
    const before = await ownerPool.query(
      "select count(*)::int as n from public.policy_passages where org_id = $1 and document_id = 'warranty'",
      [ORG_A]
    );
    const tooLarge = `# Warranty Policy\n1. ${"x".repeat(20_100)}`;
    const res = await callTool(
      CONTEXT_SEARCH_A,
      "add_policy_document",
      { document_id: "warranty", text: tooLarge },
      { pool: connectorPool }
    );
    expect(res.result?.isError).toBe(true);
    expect(res.result?.content[0].text).toMatch(/too large/i);
    expect(res.result?.content[0].text).toMatch(/20000/);

    const after = await ownerPool.query(
      "select count(*)::int as n from public.policy_passages where org_id = $1 and document_id = 'warranty'",
      [ORG_A]
    );
    expect(after.rows[0]!.n).toBe(before.rows[0]!.n);

    const stillFound = await callTool(
      CONTEXT_SEARCH_A,
      "search_sales_policy",
      { question: "How long is the warranty?" },
      { pool: connectorPool }
    );
    expect(stillFound.result?.structuredContent.passages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          content: "Products carry a 24-month warranty.",
        }),
      ])
    );
  });
});

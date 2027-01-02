import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Pool } from "pg";
import { createTenantDb, type TenantDb } from "../src/tenant";
import { replacePolicyDocument } from "../src/policy-store";
import { deterministicTestEmbedding } from "../src/embeddings";
const hasTestDb = Boolean(process.env.TEST_DATABASE_URL && process.env.TEST_CONNECTOR_DATABASE_URL);


// Integration test against the throwaway step-16-test branch. The connector
// role writes and reads inside tenant transactions, so forced RLS and the
// grants from migration 0009 are exercised for real. Owner access is only used
// to verify rows and clean up.

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const TEST_CONNECTOR_DATABASE_URL = process.env.TEST_CONNECTOR_DATABASE_URL;


const ORG_A = "org-policy-store-a";
const ORG_B = "org-policy-store-b";

let ownerPool: Pool;
let connectorPool: Pool;
let connectorDb: TenantDb;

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
  connectorDb = createTenantDb(connectorPool);

  const roleRes = await connectorPool.query(
    "select current_user as role, rolbypassrls from pg_roles where rolname = current_user"
  );
  if (
    roleRes.rows[0]?.role !== "learn_mcp_connector" ||
    roleRes.rows[0]?.rolbypassrls !== false
  ) {
    throw new Error(
      "TEST_CONNECTOR_DATABASE_URL must connect as learn_mcp_connector with rolbypassrls = false"
    );
  }

  await ownerPool.query(
    "delete from public.policy_documents where org_id in ($1, $2)",
    [ORG_A, ORG_B]
  );
});

afterAll(async () => {
  if (!hasTestDb) return;
  await ownerPool.query(
    "delete from public.policy_documents where org_id in ($1, $2)",
    [ORG_A, ORG_B]
  );
  await ownerPool.end();
  await connectorPool.end();
});

function embeddedDocument(
  documentId: string,
  title: string,
  rules: Array<{ line: number; content: string }>
) {
  return {
    documentId,
    title,
    passages: rules.map((rule) => ({
      line: rule.line,
      content: rule.content,
      embedding: deterministicTestEmbedding(rule.content),
    })),
  };
}

describe.skipIf(!hasTestDb)("replacePolicyDocument", () => {
  it.skipIf(!hasTestDb)("stores one passage per rule with its line and 1,024-dimension embedding", async () => {
    const doc = embeddedDocument("returns", "Returns Policy", [
      { line: 2, content: "Unopened items may be returned within 30 days." },
      { line: 3, content: "Opened items may be returned within 14 days." },
      { line: 5, content: "Clearance items are final sale." },
    ]);

    await connectorDb.forTenant({ orgId: ORG_A }, (tx) =>
      replacePolicyDocument(tx, ORG_A, doc)
    );

    const stored = await connectorDb.forTenant({ orgId: ORG_A }, (tx) =>
      tx.query(
        `select d.title, p.document_id, p.line, p.content,
                vector_dims(p.embedding)::int as dims
         from public.policy_documents d
         join public.policy_passages p
           on p.org_id = d.org_id and p.document_id = d.document_id
         where d.org_id = $1
         order by p.line`,
        [ORG_A]
      )
    );

    expect(stored.rows).toEqual([
      {
        title: "Returns Policy",
        document_id: "returns",
        line: 2,
        content: "Unopened items may be returned within 30 days.",
        dims: 1024,
      },
      {
        title: "Returns Policy",
        document_id: "returns",
        line: 3,
        content: "Opened items may be returned within 14 days.",
        dims: 1024,
      },
      {
        title: "Returns Policy",
        document_id: "returns",
        line: 5,
        content: "Clearance items are final sale.",
        dims: 1024,
      },
    ]);
  });

  it.skipIf(!hasTestDb)("replaces the previous version of the document in one transaction", async () => {
    const replacement = embeddedDocument("returns", "Returns Policy v2", [
      { line: 4, content: "Returns are accepted within 21 days with a receipt." },
    ]);

    await connectorDb.forTenant({ orgId: ORG_A }, (tx) =>
      replacePolicyDocument(tx, ORG_A, replacement)
    );

    const result = await connectorDb.forTenant({ orgId: ORG_A }, (tx) =>
      tx.query(
        `select d.title, p.line, p.content
         from public.policy_documents d
         left join public.policy_passages p
           on p.org_id = d.org_id and p.document_id = d.document_id
         where d.org_id = $1 and d.document_id = $2`,
        [ORG_A, "returns"]
      )
    );
    expect(result.rows).toEqual([
      {
        title: "Returns Policy v2",
        line: 4,
        content: "Returns are accepted within 21 days with a receipt.",
      },
    ]);
  });

  it.skipIf(!hasTestDb)("keeps each company's passages invisible to the other company", async () => {
    await connectorDb.forTenant({ orgId: ORG_B }, (tx) =>
      replacePolicyDocument(
        tx,
        ORG_B,
        embeddedDocument("discounts", "Discount Policy", [
          { line: 2, content: "Discounts up to 10% need no approval." },
        ])
      )
    );

    const bForA = await connectorDb.forTenant({ orgId: ORG_A }, (tx) =>
      tx.query(
        "select document_id from public.policy_passages where org_id = $1",
        [ORG_B]
      )
    );
    expect(bForA.rows).toEqual([]);

    const aForB = await connectorDb.forTenant({ orgId: ORG_B }, (tx) =>
      tx.query(
        "select document_id from public.policy_passages where org_id = $1",
        [ORG_A]
      )
    );
    expect(aForB.rows).toEqual([]);

    const bOwn = await connectorDb.forTenant({ orgId: ORG_B }, (tx) =>
      tx.query(
        "select document_id, line, content from public.policy_passages where org_id = $1",
        [ORG_B]
      )
    );
    expect(bOwn.rows).toEqual([
      {
        document_id: "discounts",
        line: 2,
        content: "Discounts up to 10% need no approval.",
      },
    ]);
  });

  it.skipIf(!hasTestDb)("refuses to write a document for another company while a tenant is set", async () => {
    await expect(
      connectorDb.forTenant({ orgId: ORG_A }, (tx) =>
        replacePolicyDocument(
          tx,
          ORG_B,
          embeddedDocument("discounts", "Wrong Company", [
            { line: 2, content: "This must never be stored for B under A's context." },
          ])
        )
      )
    ).rejects.toThrow(/row-level security/i);

    const leaked = await connectorDb.forTenant({ orgId: ORG_B }, (tx) =>
      tx.query(
        "select title from public.policy_documents where org_id = $1 and document_id = $2",
        [ORG_B, "discounts"]
      )
    );
    expect(leaked.rows).toEqual([
      { title: "Discount Policy" },
    ]);
  });

  it.skipIf(!hasTestDb)("rejects invalid documents before touching the database", async () => {
    await expect(
      replacePolicyDocument({ query: async () => ({ rows: [], rowCount: 0 } as never) } as never, ORG_A, {
        documentId: "bad",
        title: "Bad Policy",
        passages: [
          { line: 2, content: "Same line twice", embedding: deterministicTestEmbedding("x") },
          { line: 2, content: "Same line twice", embedding: deterministicTestEmbedding("x") },
        ],
      })
    ).rejects.toThrow(/Duplicate passage line/);

    await expect(
      replacePolicyDocument({ query: async () => ({ rows: [], rowCount: 0 } as never) } as never, ORG_A, {
        documentId: "empty",
        title: "Empty Policy",
        passages: [],
      })
    ).rejects.toThrow(/at least one rule/);
  });
});

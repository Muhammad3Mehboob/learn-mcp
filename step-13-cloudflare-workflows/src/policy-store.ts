import { validateEmbeddingVector } from "./embeddings";
import type { TenantTx } from "./tenant";

// ============================================================================
// Store a policy document and its passages inside a tenant transaction
// ============================================================================
// Every row carries org_id, and callers pass the verified tenant's orgId from
// TenantContext (or a CLI argument already checked by the caller). The
// transaction must already have app.tenant_id set (forTenant does this), so
// forced row-level security applies to both the delete and the inserts.

export interface EmbeddedPassage {
  line: number;
  content: string;
  embedding: number[];
}

export interface EmbeddedPolicyDocument {
  documentId: string;
  title: string;
  passages: EmbeddedPassage[];
}

function vectorLiteral(vector: number[]): string {
  // pgvector accepts a JSON array as text input; validate once more before
  // the database sees it so a bad vector can never be stored.
  const validated = validateEmbeddingVector(vector);
  return JSON.stringify(validated);
}

export async function replacePolicyDocument(
  tx: TenantTx,
  orgId: string,
  document: EmbeddedPolicyDocument
): Promise<void> {
  if (!orgId) throw new Error("replacePolicyDocument requires an orgId");
  if (!document.documentId.trim()) {
    throw new Error("replacePolicyDocument requires a documentId");
  }
  if (!document.title.trim()) {
    throw new Error("replacePolicyDocument requires a title");
  }
  if (document.passages.length === 0) {
    throw new Error("A policy document needs at least one rule/passage");
  }
  const seenLines = new Set<number>();
  for (const passage of document.passages) {
    if (!Number.isInteger(passage.line) || passage.line < 1) {
      throw new Error("A passage line must be a positive integer");
    }
    if (seenLines.has(passage.line)) {
      throw new Error(`Duplicate passage line ${passage.line}`);
    }
    seenLines.add(passage.line);
    if (!passage.content.trim()) {
      throw new Error("A passage must have content");
    }
  }

  // Delete the previous version first; policy_passages cascades by
  // (org_id, document_id), so an update can never mix old and new rules.
  await tx.query(
    "delete from public.policy_documents where org_id = $1 and document_id = $2",
    [orgId, document.documentId]
  );

  await tx.query(
    `insert into public.policy_documents (org_id, document_id, title, updated_at)
     values ($1, $2, $3, now())`,
    [orgId, document.documentId, document.title]
  );

  for (const passage of document.passages) {
    await tx.query(
      `insert into public.policy_passages
         (org_id, document_id, line, content, embedding)
       values ($1, $2, $3, $4, $5::vector)`,
      [
        orgId,
        document.documentId,
        passage.line,
        passage.content,
        vectorLiteral(passage.embedding),
      ]
    );
  }
}

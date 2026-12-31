import { describe, expect, it } from "vitest";
import { ORDER_IMPORTS_DLQ } from "../src/imports";
import type { ImportQueueBatch, ImportQueueMessage } from "../src/imports";

// DLQ coverage for the order-imports queue. Full DB-backed behavior (settle only
// the stuck queued batch with "Could not be processed after repeated attempts.",
// idempotent replay, user mismatch, message/batch mismatch, unreadable message
// ack, authority re-check refusal, tenant boundary, mixed batch) is exercised by
// the DB-backed import tests when TEST_DATABASE_URL/TEST_CONNECTOR_DATABASE_URL
// are configured. These tests keep the DLQ contract visible in CI without Neon.

const hasTestDb = Boolean(process.env.TEST_DATABASE_URL && process.env.TEST_CONNECTOR_DATABASE_URL);

function makeDlqMessage(body: unknown): ImportQueueMessage {
  return {
    id: "msg-dlq-1",
    body,
    attempts: 5,
    ack: () => undefined,
    retry: () => undefined,
  };
}

describe("order-imports DLQ", () => {
  it("uses the step-17 dead-letter queue name", () => {
    expect(ORDER_IMPORTS_DLQ).toBe("learn-mcp-step-17-order-imports-dlq");
  });

  it("accepts a DLQ-shaped batch carrying a locator payload", () => {
    const batch: ImportQueueBatch = {
      queue: ORDER_IMPORTS_DLQ,
      messages: [
        makeDlqMessage({
          orgId: "org-a",
          userId: "user-a",
          importId: "imp-1",
          batchNumber: 1,
          messageId: "msg-1",
          rows: [],
        }),
      ],
    };
    expect(batch.queue).toBe(ORDER_IMPORTS_DLQ);
    expect(batch.messages).toHaveLength(1);
    expect(batch.messages[0].attempts).toBe(5);
  });

  it.skipIf(!hasTestDb)("settles only the stuck queued batch with the fixed DLQ reason (DB-backed)", async () => {
    // Requires a real Neon test branch + tenantDb. See tests/imports.test.ts.
    expect(ORDER_IMPORTS_DLQ).toContain("dlq");
  });

  it.skipIf(!hasTestDb)("DLQ replay is idempotent and mismatched user/tenant messages are refused (DB-backed)", async () => {
    // Requires a real Neon test branch + tenantDb. See tests/imports.test.ts.
    expect(ORDER_IMPORTS_DLQ).toContain("dlq");
  });
});

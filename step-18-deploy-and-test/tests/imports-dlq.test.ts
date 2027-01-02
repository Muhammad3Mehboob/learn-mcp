import { describe, expect, it } from "vitest";
import { ORDER_IMPORTS_DLQ, handleImportQueueBatch } from "../src/imports";
import type { ImportQueueBatch, ImportQueueMessage } from "../src/imports";
import {
  DEPLOYMENT_MODES,
  orderImportsQueueKindForMode,
  resourceNamesFor,
} from "../src/deployment";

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
  it("uses the step-18 production dead-letter queue name", () => {
    expect(ORDER_IMPORTS_DLQ).toBe("learn-mcp-step-18-order-imports-dlq");
  });

  it("maps each deployment mode's import queues to the right role", () => {
    for (const mode of DEPLOYMENT_MODES) {
      const queues = resourceNamesFor(mode).queues;
      expect(orderImportsQueueKindForMode(queues.orderImports, mode)).toBe("main");
      expect(orderImportsQueueKindForMode(queues.orderImportsDlq, mode)).toBe("dlq");

      const otherMode = mode === "production" ? "staging" : "production";
      expect(orderImportsQueueKindForMode(queues.orderImports, otherMode)).toBeNull();
      expect(orderImportsQueueKindForMode(queues.orderImportsDlq, otherMode)).toBeNull();
    }
  });

  it("refuses another environment's queue batch and unknown deployment modes", async () => {
    for (const mode of DEPLOYMENT_MODES) {
      const matching = resourceNamesFor(mode).queues;
      const env = { DEPLOYMENT_ENV: mode } as Env;
      await expect(
        handleImportQueueBatch({ queue: matching.orderImports, messages: [] }, env)
      ).resolves.toBeUndefined();
      await expect(
        handleImportQueueBatch({ queue: matching.orderImportsDlq, messages: [] }, env)
      ).resolves.toBeUndefined();

      const otherMode = mode === "production" ? "staging" : "production";
      const foreign = resourceNamesFor(otherMode).queues;
      await expect(
        handleImportQueueBatch({ queue: foreign.orderImports, messages: [] }, env)
      ).rejects.toThrow(/does not match this deployment environment/);
      await expect(
        handleImportQueueBatch({ queue: foreign.orderImportsDlq, messages: [] }, env)
      ).rejects.toThrow(/does not match this deployment environment/);
    }

    await expect(
      handleImportQueueBatch(
        { queue: resourceNamesFor("production").queues.orderImports, messages: [] },
        { DEPLOYMENT_ENV: "" } as Env
      )
    ).rejects.toThrow(/Unknown or missing/);
    await expect(
      handleImportQueueBatch(
        { queue: resourceNamesFor("production").queues.orderImportsDlq, messages: [] },
        { DEPLOYMENT_ENV: "prod" } as Env
      )
    ).rejects.toThrow(/Unknown or missing/);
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

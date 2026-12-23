import { bindings, defineConfig, exports, triggers } from "@cloudflare/config";

export default {
  worker: {
    name: "learn-mcp-step-12",
    entrypoint: "src/index.ts",
    compatibilityDate: "2026-12-22",
    // Queue consumers. The same Worker consumes both queues: the queue()
    // handler tells them apart with batch.queue. The queue names include the
    // step number so later steps copying this config cannot take step 12's
    // messages (a queue has exactly one active consumer).
    triggers: [
      triggers.queue({
        name: "learn-mcp-step-12-order-imports",
        // Messages that still fail after maxRetries move here instead of being
        // deleted, so a consumer can settle their rows as failed.
        deadLetterQueue: "learn-mcp-step-12-order-imports-dlq",
        // Up to 10 messages (up to 500 CSV rows) per queue() invocation.
        maxBatchSize: 10,
        // Send a partially filled batch after 5 seconds instead of waiting for
        // 10 messages.
        maxBatchTimeout: 5,
        // First attempt plus 3 retries before a message goes to the DLQ.
        maxRetries: 3,
        // Seconds to wait before retrying a failed message.
        retryDelay: 30,
      }),
      triggers.queue({
        name: "learn-mcp-step-12-order-imports-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        // Last chance: the DLQ has no dead-letter queue of its own, so give an
        // infrastructure outage a longer window (~5 minutes) before giving up.
        maxRetries: 5,
        retryDelay: 60,
      }),
    ],
    // The UserState Durable Object class is exported from src/index.ts. The
    // config entry declares it to the Worker so Cloudflare creates it with
    // SQLite-backed storage and the Worker reaches it through ctx.exports.
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      DB: {
        type: "d1",
        id: "08defa13-1546-4f8a-aba1-c58b6a4987f1",
        name: "learn-mcp-step-12-auth",
      },
      BETTER_AUTH_URL: { 
        type: "text",
        value: "https://learn-mcp-step-12.mehboobmuhammad125.workers.dev",
      },
      // Hyperdrive pools connections to Neon's production branch (step-12).
      // Caching is off on the config itself: the cache key does not include the
      // per-transaction tenant, so a cached row could cross companies.
      // Locally, `cf dev` uses CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
      // from the git-ignored .env (the step-12-dev branch).
      HYPERDRIVE: {
        type: "hyperdrive",
        id: "458a6a607d3f427ba6bdf507d9dc131f",
      },
      // Dedicated Neon database (stockroom_enterprise) for enterprise-tier
      // companies. The tenant router selects this binding from the D1 tenants
      // row; caching is disabled here for the same reason as HYPERDRIVE.
      HYPERDRIVE_ENTERPRISE: {
        type: "hyperdrive",
        id: "ca0997f5b3494d61bb175f1fb6c95c13",
      },
      // Per-company settings cache. Keys always start with the verified
      // company (`org:<orgId>:settings`) and are cleared on every update.
      SETTINGS_KV: {
        type: "kv",
        id: "61ef337a9d5646e18e1f161054f112dd",
      },
      // Workers AI binding. Embeddings use @cf/baai/bge-m3 (1,024 dimensions)
      // so passages, product descriptions and questions share one vector space.
      AI: {
        type: "ai",
      },
      // Producer binding for the order-import queue. bulk_import_orders sends
      // one message per batch of 50 CSV rows through it. The consumer trigger
      // above keeps the same queue's name.
      ORDER_IMPORTS: bindings.queue({
        name: "learn-mcp-step-12-order-imports",
      }),
    },
  },
};

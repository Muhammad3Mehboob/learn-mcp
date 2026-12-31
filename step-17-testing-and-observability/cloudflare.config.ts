import { bindings, defineConfig, exports, triggers } from "@cloudflare/config";

export default {
  worker: {
    name: "learn-mcp-step-17",
    entrypoint: "src/index.ts",
    compatibilityDate: "2026-12-30",
    // Workers Logs collects the structured JSON audit and error lines emitted
    // with console.error. Cloudflare keeps Workers Logs only for a limited time
    // and they are not easy to query, so export them to an external log
    // destination if a longer audit trail is needed. Audit lines never include
    // tokens, tool arguments or personal data (see src/audit.ts).
    observability: {
      enabled: true,
      logs: {
        enabled: true,
        invocationLogs: true,
      },
      traces: {
        enabled: true,
      },
    },
    // Queue consumers. The same Worker consumes both queues: the queue()
    // handler tells them apart with batch.queue. The queue names include the
    // step number so later steps copying this config cannot take this
    // step's messages (a queue has exactly one active consumer).
    triggers: [
      // Cron sweep: publish pending outbox rows (service identity, per-tenant RLS tx).
      triggers.scheduled({ schedule: "*/5 * * * *" }),
      triggers.queue({
        name: "learn-mcp-step-17-order-imports",
        // Messages that still fail after maxRetries move here instead of being
        // deleted, so a consumer can settle their rows as failed.
        deadLetterQueue: "learn-mcp-step-17-order-imports-dlq",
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
        name: "learn-mcp-step-17-order-imports-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        // Last chance: the DLQ has no dead-letter queue of its own, so give an
        // infrastructure outage a longer window (~5 minutes) before giving up.
        maxRetries: 5,
        retryDelay: 60,
      }),
      // Events outbox publisher / delivery queue. The handler publishes outbox
      // rows and delivers matching subscriptions. Delivery is at-least-once and
      // idempotent by (org_id, event_id, subscription_id).
      triggers.queue({
        name: "learn-mcp-step-17-events",
        deadLetterQueue: "learn-mcp-step-17-events-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 5,
        retryDelay: 30,
      }),
      triggers.queue({
        name: "learn-mcp-step-17-events-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 5,
        maxRetries: 3,
        retryDelay: 60,
      }),
    ],
    // The UserState Durable Object class is exported from src/index.ts. The
    // config entry declares it to the Worker so Cloudflare creates it with
    // SQLite-backed storage and the Worker reaches it through ctx.exports.
    //
    // CompanyState is the per-company Durable Object (named org:<orgId>) that
    // holds event subscriptions for the company. One place to fan out a
    // company-wide event to all subscribed members of that company.
    //
    // GenerateSalesReport is the step 17 Workflow class, also exported from
    // src/index.ts. Its instances read a year of sales data in durable steps
    // and wait for an admin's approval before publishing the report.
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
      CompanyState: exports.durableObject({ storage: "sqlite" }),
      GenerateSalesReport: exports.workflow({
        name: "learn-mcp-step-17-sales-report",
      }),
    },
    env: {
      DB: {
        type: "d1",
        id: "1fc562a2-384e-4daa-ad7f-72da355d405c",
        name: "learn-mcp-step-17-auth",
      },
      BETTER_AUTH_URL: { 
        type: "text",
        value: "https://learn-mcp-step-17.mehboobmuhammad125.workers.dev",
      },
      // Hyperdrive pools connections to Neon's production branch (step-17).
      // Caching is off on the config itself: the cache key does not include the
      // per-transaction tenant, so a cached row could cross companies.
      // Locally, `cf dev` uses CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
      // from the git-ignored .env (the step-17-dev branch).
      HYPERDRIVE: {
        type: "hyperdrive",
        id: "dcc4b64ec6674d63ae8a25e17679239d",
      },
      // Dedicated Neon database (stockroom_enterprise) for enterprise-tier
      // companies. The tenant router selects this binding from the D1 tenants
      // row; caching is disabled here for the same reason as HYPERDRIVE.
      HYPERDRIVE_ENTERPRISE: {
        type: "hyperdrive",
        id: "a06a7d2617e74131ae5216ea61c81a4c",
      },
      // Per-company settings cache. Keys always start with the verified
      // company (`org:<orgId>:settings`) and are cleared on every update.
      SETTINGS_KV: {
        type: "kv",
        id: "55551b82eba84df291ff5fbae5df753a",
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
        name: "learn-mcp-step-17-order-imports",
      }),
      // Producer binding for the events outbox queue. The server publishes one
      // message per outbox event after the transaction commits.
      EVENTS: bindings.queue({
        name: "learn-mcp-step-17-events",
      }),
      // Workflow binding for the sales-report job declared in exports above.
      // start_sales_report creates an instance and returns its run ID; the
      // status and approval tools look up and signal that instance by ID.
      REPORT_WORKFLOW: bindings.workflow({
        name: "learn-mcp-step-17-sales-report",
        worker: "learn-mcp-step-17",
        exportName: "GenerateSalesReport",
      }),
    },
  },
};



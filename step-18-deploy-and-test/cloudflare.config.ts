import {
  bindings,
  defineConfig,
  exports,
  triggers,
} from "@cloudflare/config/public";
import {
  parseDeploymentMode,
  publicOriginFor,
  resourceNamesFor,
  type DeploymentMode,
} from "./src/deployment.ts";

// ---------------------------------------------------------------------------
// Non-secret resource configuration per deployed environment.
//
// Fill these IDs after creating the Cloudflare resources for each environment.
// They are identifiers, not secrets: secrets are declared with bindings.secret()
// and set with `cf workers secrets update` (never in this file or Git).
//
// Dev and test are local-only and use clearly local placeholder ids so they can
// never point at a deployed database, KV namespace or Hyperdrive config.
// ---------------------------------------------------------------------------
interface DeployedResourceIds {
  d1Id: string;
  kvId: string;
  hyperdriveId: string;
  hyperdriveEnterpriseId: string;
}

const STAGING_RESOURCES: DeployedResourceIds = {
  d1Id: "4ae23858-d21e-4a7e-b9e3-b22067e076b4",
  kvId: "40f8de83c23448b0855861d836324637",
  hyperdriveId: "50891a3855244e9b9c968134146cd0e9",
  hyperdriveEnterpriseId:
    "eff8559f9ea7452db21e5c8f681c0240",
};

const PRODUCTION_RESOURCES: DeployedResourceIds = {
  d1Id: "51252061-03a2-4813-a3e8-2377915a2bab",
  kvId: "2e843c0b30774cc4a985741d117ee312",
  hyperdriveId: "REPLACE_WITH_STEP_18_HYPERDRIVE_ID",
  hyperdriveEnterpriseId:
    "REPLACE_WITH_STEP_18_HYPERDRIVE_ENTERPRISE_ID",
};

const LOCAL_DEV_RESOURCES: DeployedResourceIds = {
  d1Id: "local-dev-only-d1",
  kvId: "local-dev-only-kv",
  hyperdriveId: "local-dev-only-hyperdrive",
  hyperdriveEnterpriseId: "local-dev-only-hyperdrive-enterprise",
};

const LOCAL_TEST_RESOURCES: DeployedResourceIds = {
  d1Id: "local-test-only-d1",
  kvId: "local-test-only-kv",
  hyperdriveId: "local-test-only-hyperdrive",
  hyperdriveEnterpriseId: "local-test-only-hyperdrive-enterprise",
};

function resourceIdsFor(mode: DeploymentMode): DeployedResourceIds {
  switch (mode) {
    case "staging":
      return STAGING_RESOURCES;
    case "production":
      return PRODUCTION_RESOURCES;
    case "dev":
      return LOCAL_DEV_RESOURCES;
    case "test":
      return LOCAL_TEST_RESOURCES;
  }
}

export function configForMode(rawMode: string | undefined) {
  const mode = parseDeploymentMode(rawMode);
  const resources = resourceNamesFor(mode);
  const ids = resourceIdsFor(mode);
  const workerName = resources.workerName;
  const queues = resources.queues;
  const deployed = mode === "staging" || mode === "production";
  const authUrl = publicOriginFor(mode);

  return {
    worker: {
      name: workerName,
      entrypoint: "src/index.ts",
      compatibilityDate: "2026-12-31",
      // Custom domains are deferred for now. Deployed modes use their own
      // workers.dev hostnames; dev and test are local-only.
      ...(deployed
        ? {
            workersDev: true,
            previewUrls: false,
          }
        : {}),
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
      // handler tells them apart with batch.queue. Names are unique per mode
      // because a queue has exactly one active consumer per account.
      triggers: [
        // Cron sweep: publish pending outbox rows (service identity, per-tenant RLS tx).
        triggers.scheduled({ schedule: "*/5 * * * *" }),
        triggers.queue({
          name: queues.orderImports,
          // Messages that still fail after maxRetries move here instead of being
          // deleted, so a consumer can settle their rows as failed.
          deadLetterQueue: queues.orderImportsDlq,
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
          name: queues.orderImportsDlq,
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
          name: queues.events,
          deadLetterQueue: queues.eventsDlq,
          maxBatchSize: 10,
          maxBatchTimeout: 5,
          maxRetries: 5,
          retryDelay: 30,
        }),
        triggers.queue({
          name: queues.eventsDlq,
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
      // holds event subscriptions for the company.
      //
      // GenerateSalesReport is the step 18 Workflow class, also exported from
      // src/index.ts. Its instances read a year of sales data in durable steps
      // and wait for an admin's approval before publishing the report.
      exports: {
        UserState: exports.durableObject({ storage: "sqlite" }),
        CompanyState: exports.durableObject({ storage: "sqlite" }),
        GenerateSalesReport: exports.workflow({
          name: resources.workflowName,
        }),
      },
      env: {
        DB: bindings.d1({
          id: ids.d1Id,
          name: resources.d1Name,
        }),
        BETTER_AUTH_URL: bindings.text(authUrl),
        DEPLOYMENT_ENV: bindings.text(mode),
        BETTER_AUTH_SECRET: bindings.secret(),
        CONFIRMATION_HMAC_KEY: bindings.secret(),
        // Hyperdrive pools connections to this environment's Neon database.
        // Caching is off on the config itself: the cache key does not include
        // the per-transaction tenant, so a cached row could cross companies.
        // Locally, `cf dev` uses
        // CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE from the
        // git-ignored .env (the step-18-dev branch).
        HYPERDRIVE: bindings.hyperdrive({ id: ids.hyperdriveId }),
        // Dedicated Neon database (stockroom_enterprise) for enterprise-tier
        // companies. The tenant router selects this binding from the D1 tenants
        // row; caching is disabled here for the same reason as HYPERDRIVE.
        HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
          id: ids.hyperdriveEnterpriseId,
        }),
        // Per-company settings cache. Keys always start with the verified
        // company (`org:<orgId>:settings`) and are cleared on every update.
        SETTINGS_KV: bindings.kv({ id: ids.kvId }),
        // Workers AI binding. Embeddings use @cf/baai/bge-m3 (1,024 dimensions)
        // so passages, product descriptions and questions share one vector space.
        AI: bindings.ai(),
        // Producer binding for the order-import queue. bulk_import_orders sends
        // one message per batch of 50 CSV rows through it. The consumer trigger
        // above keeps the same queue's name.
        ORDER_IMPORTS: bindings.queue({ name: queues.orderImports }),
        // Producer binding for the events outbox queue. The server publishes one
        // message per outbox event after the transaction commits.
        EVENTS: bindings.queue({ name: queues.events }),
        // Workflow binding for the sales-report job declared in exports above.
        // start_sales_report creates an instance and returns its run ID; the
        // status and approval tools look up and signal that instance by ID.
        REPORT_WORKFLOW: bindings.workflow({
          name: resources.workflowName,
          worker: workerName,
          exportName: "GenerateSalesReport",
        }),
      },
    },
  };
}

export default defineConfig(({ mode }) => configForMode(mode));

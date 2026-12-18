export default {
  worker: {
    name: "learn-mcp-step-07",
    entrypoint: "src/index.ts",
    compatibilityDate: "2026-12-17",
    env: {
      DB: {
        type: "d1",
        id: "d175fffc-9688-4015-ae42-3ad05d699744",
        name: "learn-mcp-step-07-auth",
      },
      BETTER_AUTH_URL: { 
        type: "text",
        value: "https://learn-mcp-step-07.mehboobmuhammad125.workers.dev",
      },
      // Hyperdrive pools connections to Neon's production branch (step-07).
      // Caching is off on the config itself: the cache key does not include the
      // per-transaction tenant, so a cached row could cross companies.
      // Locally, `cf dev` uses CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
      // from the git-ignored .env (the step-07-dev branch).
      HYPERDRIVE: {
        type: "hyperdrive",
        id: "5700b904805e467795a1ac214d5313b3",
      },
      // Dedicated Neon database (stockroom_enterprise) for enterprise-tier
      // companies. The tenant router selects this binding from the D1 tenants
      // row; caching is disabled here for the same reason as HYPERDRIVE.
      HYPERDRIVE_ENTERPRISE: {
        type: "hyperdrive",
        id: "e0f0ed33fa5e4fdfb0a1b13889078aed",
      },
      // Per-company settings cache. Keys always start with the verified
      // company (`org:<orgId>:settings`) and are cleared on every update.
      SETTINGS_KV: {
        type: "kv",
        id: "9ad6f36f43cf4604b3761c57b0537bcf",
      },
    },
  },
};

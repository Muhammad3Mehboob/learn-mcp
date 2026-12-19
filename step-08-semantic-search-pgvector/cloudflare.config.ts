export default {
  worker: {
    name: "learn-mcp-step-08",
    entrypoint: "src/index.ts",
    compatibilityDate: "2026-12-18",
    env: {
      DB: {
        type: "d1",
        id: "af6f97d9-53b2-4112-8591-15fed9926c7d",
        name: "learn-mcp-step-08-auth",
      },
      BETTER_AUTH_URL: { 
        type: "text",
        value: "https://learn-mcp-step-08.mehboobmuhammad125.workers.dev",
      },
      // Hyperdrive pools connections to Neon's production branch (step-08).
      // Caching is off on the config itself: the cache key does not include the
      // per-transaction tenant, so a cached row could cross companies.
      // Locally, `cf dev` uses CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
      // from the git-ignored .env (the step-08-dev branch).
      HYPERDRIVE: {
        type: "hyperdrive",
        id: "934d5bb33d544dbe8e28d007cf4fbfe5",
      },
      // Dedicated Neon database (stockroom_enterprise) for enterprise-tier
      // companies. The tenant router selects this binding from the D1 tenants
      // row; caching is disabled here for the same reason as HYPERDRIVE.
      HYPERDRIVE_ENTERPRISE: {
        type: "hyperdrive",
        id: "15ef811ba82b431a8873d829dac9f2b2",
      },
      // Per-company settings cache. Keys always start with the verified
      // company (`org:<orgId>:settings`) and are cleared on every update.
      SETTINGS_KV: {
        type: "kv",
        id: "d31dd50acc5b42f5b3c6d3fec3954e7a",
      },
      // Workers AI binding. Embeddings use @cf/baai/bge-m3 (1,024 dimensions)
      // so passages, product descriptions and questions share one vector space.
      AI: {
        type: "ai",
      },
    },
  },
};

export default {
  worker: {
    name: "learn-mcp-step-10",
    entrypoint: "src/index.ts",
    compatibilityDate: "2026-12-20",
    env: {
      DB: {
        type: "d1",
        id: "2fbde92a-8923-4edf-8771-f440c2c65790",
        name: "learn-mcp-step-10-auth",
      },
      BETTER_AUTH_URL: { 
        type: "text",
        value: "https://learn-mcp-step-10.mehboobmuhammad125.workers.dev",
      },
      // Hyperdrive pools connections to Neon's production branch (step-10).
      // Caching is off on the config itself: the cache key does not include the
      // per-transaction tenant, so a cached row could cross companies.
      // Locally, `cf dev` uses CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
      // from the git-ignored .env (the step-10-dev branch).
      HYPERDRIVE: {
        type: "hyperdrive",
        id: "023a0595f4cf4e92a8e69323f488d78b",
      },
      // Dedicated Neon database (stockroom_enterprise) for enterprise-tier
      // companies. The tenant router selects this binding from the D1 tenants
      // row; caching is disabled here for the same reason as HYPERDRIVE.
      HYPERDRIVE_ENTERPRISE: {
        type: "hyperdrive",
        id: "5a5448192fd64aeca03e8266cc793705",
      },
      // Per-company settings cache. Keys always start with the verified
      // company (`org:<orgId>:settings`) and are cleared on every update.
      SETTINGS_KV: {
        type: "kv",
        id: "0898bd5a697f42bab438666fb077eb52",
      },
      // Workers AI binding. Embeddings use @cf/baai/bge-m3 (1,024 dimensions)
      // so passages, product descriptions and questions share one vector space.
      AI: {
        type: "ai",
      },
    },
  },
};

export default {
  worker: {
    name: "learn-mcp-step-09",
    entrypoint: "src/index.ts",
    compatibilityDate: "2026-12-20",
    env: {
      DB: {
        type: "d1",
        id: "567e3fe5-b782-4545-b959-7c7b0f3541e6",
        name: "learn-mcp-step-09-auth",
      },
      BETTER_AUTH_URL: { 
        type: "text",
        value: "https://learn-mcp-step-09.mehboobmuhammad125.workers.dev",
      },
      // Hyperdrive pools connections to Neon's production branch (step-09).
      // Caching is off on the config itself: the cache key does not include the
      // per-transaction tenant, so a cached row could cross companies.
      // Locally, `cf dev` uses CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
      // from the git-ignored .env (the step-09-dev branch).
      HYPERDRIVE: {
        type: "hyperdrive",
        id: "00b5fb1e35944d249e14e0a6738b6f80",
      },
      // Dedicated Neon database (stockroom_enterprise) for enterprise-tier
      // companies. The tenant router selects this binding from the D1 tenants
      // row; caching is disabled here for the same reason as HYPERDRIVE.
      HYPERDRIVE_ENTERPRISE: {
        type: "hyperdrive",
        id: "e191a40d62754da38eaafeb5423d4c94",
      },
      // Per-company settings cache. Keys always start with the verified
      // company (`org:<orgId>:settings`) and are cleared on every update.
      SETTINGS_KV: {
        type: "kv",
        id: "24d045aeb0e74f8f991143c53cafd76b",
      },
      // Workers AI binding. Embeddings use @cf/baai/bge-m3 (1,024 dimensions)
      // so passages, product descriptions and questions share one vector space.
      AI: {
        type: "ai",
      },
    },
  },
};

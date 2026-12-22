import { defineConfig, exports } from "@cloudflare/config";

export default {
  worker: {
    name: "learn-mcp-step-11",
    entrypoint: "src/index.ts",
    compatibilityDate: "2026-12-21",
    // The UserState Durable Object class is exported from src/index.ts. The
    // config entry declares it to the Worker so Cloudflare creates it with
    // SQLite-backed storage and the Worker reaches it through ctx.exports.
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      DB: {
        type: "d1",
        id: "0218780f-ce42-421f-8a89-f8406c2ab5d6",
        name: "learn-mcp-step-11-auth",
      },
      BETTER_AUTH_URL: { 
        type: "text",
        value: "https://learn-mcp-step-11.mehboobmuhammad125.workers.dev",
      },
      // Hyperdrive pools connections to Neon's production branch (step-11).
      // Caching is off on the config itself: the cache key does not include the
      // per-transaction tenant, so a cached row could cross companies.
      // Locally, `cf dev` uses CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
      // from the git-ignored .env (the step-11-dev branch).
      HYPERDRIVE: {
        type: "hyperdrive",
        id: "2eaf916506ea4c8b89bf4122e05f32eb",
      },
      // Dedicated Neon database (stockroom_enterprise) for enterprise-tier
      // companies. The tenant router selects this binding from the D1 tenants
      // row; caching is disabled here for the same reason as HYPERDRIVE.
      HYPERDRIVE_ENTERPRISE: {
        type: "hyperdrive",
        id: "9a22e4c0e2d24032a3e5c79a59ba9e17",
      },
      // Per-company settings cache. Keys always start with the verified
      // company (`org:<orgId>:settings`) and are cleared on every update.
      SETTINGS_KV: {
        type: "kv",
        id: "b287d40c6fbe41afbd367cbef35b63c7",
      },
      // Workers AI binding. Embeddings use @cf/baai/bge-m3 (1,024 dimensions)
      // so passages, product descriptions and questions share one vector space.
      AI: {
        type: "ai",
      },
    },
  },
};

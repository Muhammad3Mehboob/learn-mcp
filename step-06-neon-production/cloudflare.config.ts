export default {
  worker: {
    name: "learn-mcp-step-06",
    entrypoint: "src/index.ts",
    compatibilityDate: "2026-12-16",
    compatibilityFlags: ["nodejs_compat"],
    env: {
      DB: {
        type: "d1",
        id: "00b47a2f-c952-42cf-8dff-a1d1750461ef",
        name: "learn-mcp-step-06-auth",
      },
      BETTER_AUTH_URL: { 
        type: "text",
        value: "https://learn-mcp-step-06.mehboobmuhammad125.workers.dev",
      },
      // Hyperdrive pools connections to Neon's production branch (step-06).
      // Caching is off on the config itself: the cache key does not include the
      // per-transaction tenant, so a cached row could cross companies.
      // Locally, `cf dev` uses CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
      // from the git-ignored .env (the step-06-dev branch).
      HYPERDRIVE: {
        type: "hyperdrive",
        id: "b1c14bea3bf34dcfa2818dd37ed54b9f",
      },
    },
  },
};

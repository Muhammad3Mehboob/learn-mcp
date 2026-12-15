export default {
  worker: {
    name: "learn-mcp-step-05",
    entrypoint: "src/index.ts",
    compatibilityDate: "2026-12-11",
    compatibilityFlags: ["nodejs_compat"],
    env: {
      DB: {
        type: "d1",
        id: "4b8d45d7-65e1-4e54-9ac3-c3b99663b3df",
        name: "learn-mcp-step-05-auth",
      },
      BETTER_AUTH_URL: { 
        type: "text",
        value: "https://learn-mcp-step-05.mehboobmuhammad125.workers.dev",
      },
    },
  },
};

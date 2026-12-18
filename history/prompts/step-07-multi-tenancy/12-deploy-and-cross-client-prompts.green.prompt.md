ID: 12
TITLE: deploy step 07 and write client test prompts
STAGE: green
DATE_ISO: 2026-12-18
SURFACE: agent
MODEL: hy4-flash-free (provider: opencode)
FEATURE: step-07-multi-tenancy
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: Deploy step 07 and provide Claude/ChatGPT cross-company prompts
LABELS: ["step-07", "deploy", "claude", "chatgpt", "multi-tenancy", "verification"]
LINKS:
  SPEC: step-07-multi-tenancy/README.md (deploy and cross-client testing)
  TICKET: null
  ADR: step-07-multi-tenancy/TENANCY.md
  PR: null
FILES_YAML:
  - step-07-multi-tenancy/NOTES.md (modified: live URL, version, secret step, DB check command)
  - step-07-multi-tenancy/scripts/check-tenants.ts (created: read-only per-binding row report)
  - step-07-multi-tenancy/package.json (modified: check:tenants script)
TESTS_YAML:
  - npx cf deploy --dry-run (passed)
  - npm run deploy (succeeded, version ff01c34c-fbba-4ef7-997b-dec01f9624f9)
  - GET / and /.well-known/oauth-authorization-server (both 200)
  - npm run check:tenants -- demo-org (20 orders per database)
  - npm run typecheck (passed)
PROMPT_TEXT:
Deploy, then give me prompts to try in Claude and ChatGPT as two users in different companies: list orders, change settings as a member (refused) and as an admin, reconnect as a different company, and ask for another company's order by ID (refused). Include a user in two companies who picks each in turn on the deployed server, because a company picker that works locally can loop once deployed. Show me how to confirm which database each company's queries reached.

RESPONSE_TEXT:
Validated with cf deploy --dry-run, then ran npm run deploy successfully to https://learn-mcp-step-07.mehboobmuhammad125.workers.dev (version ff01c34c-fbba-4ef7-997b-dec01f9624f9) with D1, both Hyperdrive configs and the settings KV bound. Root and OAuth metadata returned 200. The Worker had no secrets, so the learner must set BETTER_AUTH_SECRET in their own terminal before sign-in; no secret was read or printed. Added scripts/check-tenants.ts and an npm check:tenants script that reads .env.tenants owner URLs without printing them and reports orders/settings rows per Hyperdrive binding; a read-only run showed demo-org has 20 orders in both neondb and stockroom_enterprise. Provided prompts for two users plus a two-company user covering list orders, admin/member settings, reconnect, another company's order ID, and picker-loop diagnostics, and the D1/Hyperdrive/check:tenants method to confirm which database each company reached. Nothing committed or pushed.

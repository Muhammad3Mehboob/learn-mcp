https://learn-mcp-step-17.mehboobmuhammad125.workers.dev/mcp

## What I did

- Added Vitest + `@cloudflare/vitest-plugin` (Workers runtime) and MCP integration tests (two-user isolation over real MCP JSON-RPC, auth 401/invalid token).
- Added eval set (30 prompts) + `npm run evals` (choice-only + read-only MCP connector run) and `evals/results.md` (manual table). Automated eval run: not run (no ANTHROPIC_API_KEY set).
- Added structured tool-call audit log (`event:"mcp_tool"`), spans (`db.tenant_transaction`, `queue.send`, `workflow.create`), Workers logs+traces enabled, and `OBSERVABILITY.md`.
- Added `ARCHITECTURE.md` (5 rules) and `scripts/check-architecture.sh` (CI). Fixed Rule 2 by using `companyObjectName`/`userObjectName` in `src/index.ts` (same names as before) and added `tests/tenant-names.test.ts`.
- Added CI workflow `.github/workflows/step-17-testing-and-observability.yml` (runs on every push/PR/dispatch, runs typecheck+tests+arch check, requires DB test secrets, fails on skipped tests).
- Created step-17 Hyperdrives (shared+enterprise, caching disabled), wired IDs in `cloudflare.config.ts`, deployed, set Worker secrets (values not recorded).

## Deliberate architecture-check failure (Rule 4 driver import demo)

Deliberate violation: added `import type { Pool as _PgPoolDemo } from "pg";` to `src/sales.ts` (not allowed by Rule 4), then ran the check, then undid the edit.

Real output:

```text
FAIL [Rule4 type-only pg import not allowed here] src/sales.ts:845: import type { Pool as _PgPoolDemo } from "pg";

Architecture check: FAILED (1 violation(s)).
```


## Evidence / status

- Typecheck: PASS (`npm run typecheck`).
- Architecture check: PASS (`bash scripts/check-architecture.sh`).
- Full test suite (both DB env vars set): 45 passed / 0 failed / 0 skipped test files; 493 passed / 0 failed / 0 skipped tests.
- Cross-tenant suite runs in CI (and locally in the full suite).
- Deployed `/mcp` URL works (deployed). Logs/trace/metrics capture: not run (no confirmed Claude/ChatGPT tool-call traffic captured).
- Evals: automated not run (no ANTHROPIC_API_KEY). Manual Claude/ChatGPT pass not run (`evals/results.md` table ready).
- Oracle (`verification/oracle.md`): drafted with direct SQL on step-17 DB (demo-org) — **answers computed by Claude, not independently by me**. MCP comparison/browser verification: not run.
- `VERIFICATION.md` drafted (level 3/4 not run).
- GitHub Actions secrets set on fork `Muhammad3Mehboob/learn-mcp` only (TEST_DATABASE_URL, TEST_CONNECTOR_DATABASE_URL). `gh` installed/logged in.

## Reflection (write in your own words)

- What I learned: I learned how to test an MCP server in the real Workers runtime with Vitest, and how structured logs, traces, and an architecture check make problems easier to see and stop.
- What was hard and how I got past it: The hardest part was keeping tenant isolation and architecture rules strict while wiring tests, observability, and CI; I got past it by running the tests/checks after each change and fixing only the real failures.
- What I will learn next on my own: I will learn to run the live MCP eval/oracle comparison with real test-user tokens and read the captured traces to debug issues faster.

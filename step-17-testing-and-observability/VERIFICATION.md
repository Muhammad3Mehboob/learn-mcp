# Verification: step-17-testing-and-observability, 2026-12-31, commit (uncommitted)

> **Label: oracle answers computed by Claude, not independently by me.** Level 4 oracle values were drafted by Claude from direct SQL on the step-17 DB (not via server code) and are not independently human-verified.

| Level | What ran | Result | Evidence |
|---|---|---|---|
| 1. Source code | `npm run typecheck` (`cf workers types && tsc && tsc -p tsconfig.widgets.json`); `bash scripts/check-architecture.sh` | PASS / PASS | Terminal output (this session). `ARCHITECTURE.md`, `scripts/check-architecture.sh`. |
| 2. Automated tests | `npx vitest run` with `TEST_DATABASE_URL` + `TEST_CONNECTOR_DATABASE_URL` set (Workers runtime, real D1/KV/DO/queues; DB-backed Neon tests; MCP integration + cross-tenant suites) | 45 passed / 0 failed / 0 skipped files; 493 passed / 0 failed / 0 skipped tests | Terminal output / `step17-test4.txt` (local). CI workflow added: `.github/workflows/step-17-testing-and-observability.yml` (runs on every push; fails on skipped tests). |
| 3. Browser | Not run (no driver selected, no signed-in browser session) | not run | `verification/browser/` (empty). |
| 4. Domain | Oracle recomputed for the two actual test-user orgs (`c3f174d9...`, `bb866825...`) from direct SQL on step-17 DB; MCP comparison script (`scripts/verify-oracle-mcp.mjs`) run attempt | not run (MCP tokens not provided; no case-to-tool mapping executed) | `verification/oracle.md` (labelled: answers computed by Claude, not independently by me). |

## Evals (supports level 2 / manual)

- Automated eval (`npm run evals`, choice-only + read-only MCP connector): **not run** (no `ANTHROPIC_API_KEY` set).
- Manual Claude/ChatGPT pass (30 prompts): **not run**. `evals/results.md` contains the table with empty results.

## What failed and what I changed

- During setup, full-suite DB-backed tests initially failed to run because `TEST_CONNECTOR_DATABASE_URL` was missing/mismatched; fixed by using the correct test env values (no code change). 
- `tests/imports.test.ts` "demoting the admin between two batches refuses the remaining batches" failed once in a full run (0 done / 120 refused) due to test isolation: previous test deleted shared fake-D1 member and did not restore it. Fix (test-only): added `beforeEach` to restore fake D1 admin/tenant state. No assertions or product code changed.
- Earlier full-suite run had 3 suite-level failures (`Connection terminated unexpectedly`, Neon) causing 49 skipped; reran those suites individually (pass) and reran full suite (all pass). Treated as transient environment.

## What this does not prove

- No live browser (level 3) confirmation of widgets/console/network on deployed server.
- Level 4 oracle answers were computed by Claude (direct SQL), not independently by the learner; no MCP-vs-oracle comparison was executed against the live server.
- No live Claude/ChatGPT manual eval pass recorded.
- No captured production logs/trace/metrics tied to real Claude/ChatGPT tool calls.
- Local test success does not prove deployed behavior under real OAuth clients beyond deploy succeeding.
- No GitHub Actions run evidence shown here (workflow added; secrets set on fork; CI run not confirmed).
- No commit/tag; nothing pushed.

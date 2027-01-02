# Lesson progress

- **Step:** 18 — Deploying and Testing on claude.ai, Claude Desktop and ChatGPT
- **Last finished:** Step-18 mode/config work, operator scripts, new CLI helpers (vitest report check, eval baseline, deploy-readiness check, staging cross-tenant gate, environment smoke), CI workflow `.github/workflows/step-18-deploy-and-test.yml`, and the instruction 5/6 artifacts: `CROSS-CLIENT-TEST-PLAN.md`, `RELEASE-CHECKLIST.md`, `REVIEW.md`, updated `DEPLOYMENT.md`, `VERIFICATION.md`, `verification/oracle.md`.
- **Next:** Owner creates the two Neon projects (production; non-production with `dev`, `staging`, `test` branches), fills `.env.hosts`, `.env.<mode>.tenants`, `.dev.vars` and `.dev.vars.test`, replaces the `REPLACE_WITH_STEP_18_*` placeholders, sets Worker secrets and GitHub environment secrets; then runs migrations, the staging deploy and the gates.
- **Still to do in this setup:** Create Cloudflare D1, KV, queues and four Hyperdrive configs; deploy staging then production with explicit modes; record the eval baseline after a real staging eval; run the cross-client test plan and the rollback rehearsal.
- **Tests:** Typecheck, architecture check and offline tests pass locally; DB-backed tests wait for the step-18 test Neon branch and `.dev.vars.test`. The CI workflow fails on any skipped test.
- **Ideas to check again:** why secrets stay out of Git and config; why queues and Workflows need unique names per account; why each mode has its own auth and tenant resources.

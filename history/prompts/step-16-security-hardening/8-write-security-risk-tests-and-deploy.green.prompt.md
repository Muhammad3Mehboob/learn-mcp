---
id: 8
title: Write security risk tests and deploy
stage: green
date: 2026-12-29
surface: agent
model: iceman-free
feature: step-16-security-hardening
branch: main
user: M Mehboob
command: user-request
labels: ["security","tests","dcr","consent","csrf","deploy","step-16"]
links:
  spec: null
  ticket: null
  adr: null
  pr: null
files:
  - step-16-security-hardening/src/dcr.ts
  - step-16-security-hardening/src/index.ts
  - step-16-security-hardening/src/auth.ts
  - step-16-security-hardening/src/event-outbox.ts
  - step-16-security-hardening/tests/security-risks.test.ts
  - step-16-security-hardening/tests/sso.test.ts
  - step-16-security-hardening/SECURITY.md
  - step-16-security-hardening/package.json
tests:
  - npx vitest run tests/security-risks.test.ts tests/sso.test.ts tests/oauth-metadata.test.ts tests/select-organization.test.ts tests/event-gaps.test.ts
  - npx vitest run tests/security-risks.test.ts
  - npx tsc --noEmit
  - npx cf build
  - npm run deploy (attempted)
---

## Prompt

Write tests for each risk in SECURITY.md and run them. Update SECURITY.md with each risk, its fix and the test that proves it, then deploy and walk me through a quick manual check in Claude and ChatGPT.

## Response snapshot

Added DCR validation (src/dcr.ts), hardened consent page (signed oauth_query verification, client/scope/redirect display, deny button, no response-key echo, redirect-origin validation, stricter CSP), path-scoped SSO trustedOrigins (R-3), refreshTokenReuseInterval=0 (R-7), fail-closed DoH webhook validation (R-9), same-origin checks for select-organization/accept-invitation/link-sso-provider POST routes (R-10), and MCP instruction disclosure cleanup (R-12). Wrote tests/security-risks.test.ts mapping R-1/R-2/R-3/R-6/R-7/R-8/R-9/R-10/R-12 and updated sso tests for path-scoped trust. Updated SECURITY.md risk register with status/fix/proof. Build passed; deploy attempted but blocked by placeholder Hyperdrive IDs in cloudflare.config.ts.

## Outcome

- ? Impact: Security-risk fixes implemented with targeted automated proofs; SECURITY.md updated per risk.
- ?? Tests: security-risks (17/17), sso/oauth-metadata/select-organization/event-gaps suites passing in targeted run; tsc shows only pre-existing project errors.
- ?? Files: DCR/consent/auth/event-outbox/index/tests/SECURITY.md updated.
- ?? Next prompts: fill real Hyperdrive IDs and secrets, deploy, run manual Claude/ChatGPT checks.
- ?? Reflection: Consent signature verification returned boolean (not params) ? test caught the handling bug.

## Evaluation notes (flywheel)

- Failure modes observed: PowerShell here-string ate JS template backticks; verifyOAuthQueryParams boolean return mishandled initially.
- Graders run and results (PASS/FAIL): targeted vitest PASS; tsc PASS for new errors.
- Prompt variant (if applicable): null
- Next experiment (smallest change to try): add integration test that signs consent query via package helper in a Node-only test lane.

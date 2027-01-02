# Step 18 production deployment plan

Status: **draft for approval — nothing implemented or provisioned yet.**

This plan covers instruction 2 of step 18. Later instructions add CI/CD, the cross-client test plan and the release checklist. Nothing outside this file has been changed.

## 1. Confirmed decisions

- **Addresses:**
  - production: `https://learn-mcp-step-18.mehboobmuhammad125.workers.dev`
  - staging: `https://learn-mcp-step-18-staging.mehboobmuhammad125.workers.dev`
  - dev: local only at `http://localhost:5173`
- **Custom domain:** deferred. No domain is purchased or configured now; no `domains` entry is added to `cloudflare.config.ts`.
- **Dev:** local only (`cf dev --mode dev`), never deployed to Cloudflare
- **Neon:** use the existing Neon project for non-production and a separate new Neon project for production. In the existing project, `step-18-dev`, `step-18-staging` and `step-18-test` are child branches of `step-17`.
- **Production approver:** GitHub user `https://github.com/Muhammad3Mehboob`
- **Environments:** `dev`, `staging`, `production`, plus internal `test` mode for Vitest/CI

Out of scope: new product features, changes to tenant-isolation rules, data migration from an earlier production deployment, or moving to another host. Existing step-17 resources and earlier steps stay untouched.

## 2. Environment matrix

| | dev (local only) | staging | production | test (CI/Vitest) |
|---|---|---|---|---|
| Cloudflare mode | `dev` | `staging` | `production` | `test` |
| Deployed? | no | yes | yes | never |
| Worker name | local only | `learn-mcp-step-18-staging` | `learn-mcp-step-18` | local only |
| Public origin | `http://localhost:5173` | `https://learn-mcp-step-18-staging.mehboobmuhammad125.workers.dev` | `https://learn-mcp-step-18.mehboobmuhammad125.workers.dev` | none |
| Declared in `domains` | none | none (`workers.dev` enabled) | none (`workers.dev` enabled) | none |
| D1 binding `DB` | local Miniflare | `learn-mcp-step-18-auth-staging` | `learn-mcp-step-18-auth` | local Miniflare |
| KV binding `SETTINGS_KV` | local Miniflare | `learn-mcp-step-18-settings-staging` | `learn-mcp-step-18-settings` | local Miniflare |
| Neon project/branch | existing project, `step-18-dev` (child of `step-17`) | existing project, `step-18-staging` (child of `step-17`) | separate new prod project, `production` branch | existing project, `step-18-test` (child of `step-17`) |
| Neon databases | dev shared + dev enterprise | staging shared + staging enterprise | prod shared + prod enterprise | test shared + test enterprise |
| `HYPERDRIVE` | local connection string to dev shared DB | staging Hyperdrive → staging shared DB | prod Hyperdrive → prod shared DB | local placeholder |
| `HYPERDRIVE_ENTERPRISE` | local connection string to dev enterprise DB | staging Hyperdrive → staging enterprise DB | prod Hyperdrive → prod enterprise DB | local placeholder |
| Durable Objects | local Miniflare | staging Worker namespace | production Worker namespace | local Miniflare |
| Queues | local simulated queues | staging queues | production queues | local simulated queues |
| Workflow | local Workflow | staging Workflow | production Workflow | local Workflow |
| `BETTER_AUTH_URL` | local origin | `https://learn-mcp-step-18-staging.mehboobmuhammad125.workers.dev` | `https://learn-mcp-step-18.mehboobmuhammad125.workers.dev` | test origin |

Only staging and production have deployed Cloudflare resources. Local dev and test use Miniflare-local D1, KV, Durable Objects, Queues and Workflow state, and connect only to their own Neon branch. No dev Worker is created. Staging and production use their separate `workers.dev` URLs until a custom domain is added later.

## 3. Addresses in `cloudflare.config.ts` (custom domain deferred)

No custom domain is configured now. Both deployed modes leave `worker.domains` unset and rely on `workers.dev`, which is available by default for a Worker without domains. The Worker names produce the two origins, and the matching `BETTER_AUTH_URL` values must be the exact origins.

Illustrative shape for the config refactor (not implemented yet):

```ts
export default defineConfig(({ mode }) => {
  switch (mode) {
    case "dev":
      return buildLocalDevProfile(); // no domains; localhost only

    case "staging":
      return buildWorkerProfile({
        workerName: "learn-mcp-step-18-staging",
        authUrl: "https://learn-mcp-step-18-staging.mehboobmuhammad125.workers.dev",
        // staging D1, KV, Hyperdrive IDs, queue names, Workflow name
      });

    case "production":
      return buildWorkerProfile({
        workerName: "learn-mcp-step-18",
        authUrl: "https://learn-mcp-step-18.mehboobmuhammad125.workers.dev",
        // production D1, KV, Hyperdrive IDs, queue names, Workflow name
      });

    case "test":
      return buildLocalTestProfile(); // no deployed IDs, no domains

    default:
      throw new Error(`Unknown or missing deployment mode: ${String(mode)}`);
  }
});
```

Each environment has its own auth database, so OAuth clients, users and tokens do not transfer between staging and production. Production explicitly disables preview URLs so an unreviewed preview cannot use production bindings or secrets. `BETTER_AUTH_URL` has no trailing slash.

**Deferred custom domain:** if a domain is bought later, the owner will add its zone to Cloudflare, declare the hostname under `worker.domains` in the matching mode, change `BETTER_AUTH_URL` to that origin and redeploy. Clients would then have to reconnect, because OAuth tokens are tied to the old `workers.dev` origin. Until then, the step 18 custom-domain item stays deferred.

## 4. Cloudflare and Neon resources

### D1 (auth only)

Only two remote databases are needed because dev is local:

- staging: `learn-mcp-step-18-auth-staging`
- production: `learn-mcp-step-18-auth`

Apply `migrations/d1` to each database before deploying code that needs it. Auth data is never copied between staging and production.

### KV (company settings)

Two remote namespaces:

- staging: `learn-mcp-step-18-settings-staging`
- production: `learn-mcp-step-18-settings`

KV keys keep the `org:<orgId>:settings` pattern. Isolation comes from the separate namespace IDs, not a prefix.

### Neon (two projects)

Use two Neon projects:

1. **Production project** (separate new project, separate account boundary from non-prod):
   - `production` branch
   - a shared database for `HYPERDRIVE`
   - an enterprise database for `HYPERDRIVE_ENTERPRISE`
2. **Existing non-production project** (the same Neon project that already contains `step-17`):
   - `step-18-dev`, `step-18-staging` and `step-18-test` branches, each created as a child of `step-17`
   - each branch has its own shared and enterprise databases

Never create staging, dev or test as children of the production branch, and never copy production data into them. The dev/staging/test branches start from the Step 17 schema/data baseline because they are children of `step-17`; apply Step 18 migrations on top as needed. Staging is built from migrations and synthetic seed data for release checks. If production-like data is needed later, use an approved, anonymised copy.

Apply every numbered migration in `migrations/` to both databases in every environment using owner URLs. Deployed Workers use the connector role (no `BYPASSRLS`) through Hyperdrive. Owner URLs stay out of Worker secrets and Git.

### Hyperdrive

Create four configs, all with **caching disabled**:

- staging: shared and enterprise
- production: shared and enterprise

Each points only at the matching environment and database. Disabled caching is required because tenant identity is set per transaction and is not part of a Hyperdrive cache key. If more dedicated enterprise tenants are added later, each needs its own database and environment-specific Hyperdrive binding in both staging and production; no binding may cross environments.

### Durable Objects (step 11)

Keep `UserState` and `CompanyState` declared under `worker.exports` in both deployed modes and in local dev/test:

```ts
exports: {
  UserState: exports.durableObject({ storage: "sqlite" }),
  CompanyState: exports.durableObject({ storage: "sqlite" }),
}
```

They are reached through `ctx.exports`. Each separately named Worker gets its own Durable Object namespace, so staging and production state is isolated automatically. Do not rename or remove these exports in a routine release: that creates a new namespace and orphans existing state. Object names stay `org:<orgId>:user:<userId>` and `org:<orgId>`. Local dev stores objects in local Miniflare state.

### Queues (step 12)

Only staging and production need remote queues: four each (main and DLQ for imports and events), eight total. Local dev and test use simulated local queues.

| Queue role | Production | Staging |
|---|---|---|
| Order imports | `learn-mcp-step-18-order-imports` | `learn-mcp-step-18-staging-order-imports` |
| Order imports DLQ | `learn-mcp-step-18-order-imports-dlq` | `learn-mcp-step-18-staging-order-imports-dlq` |
| Events | `learn-mcp-step-18-events` | `learn-mcp-step-18-staging-events` |
| Events DLQ | `learn-mcp-step-18-events-dlq` | `learn-mcp-step-18-staging-events-dlq` |

Each mode declares its own `ORDER_IMPORTS` and `EVENTS` producer bindings and its own main/DLQ consumer triggers. Because one queue has one consumer, names must be unique per account. The current hard-coded names in `src/imports.ts` and `src/event-outbox.ts` must become environment-aware before staging exists; otherwise the staging consumer would reject or misclassify its own batches. No messages are transferred between environments.

### Workflow (step 13)

Workflow names are unique per Cloudflare account. Use:

- production: `learn-mcp-step-18-sales-report`
- staging: `learn-mcp-step-18-staging-sales-report`
- local dev/test: local/test names

Each deployed mode declares `GenerateSalesReport` under `worker.exports` with its own name and binds `REPORT_WORKFLOW` to that name, its own Worker and `GenerateSalesReport`. Update `REPORT_WORKFLOW_NAME` and the related tests to be environment-aware. Workflow state, waits and approvals stay isolated. Never delete or rename a live production Workflow during a rollback.

### Workers AI

The `AI` binding is account-level and holds no per-environment data. Bind it in each mode; no separate AI resource is required. Usage and billing are shared across the account.

## 5. Configuration and code changes (after approval only)

1. **Refactor `cloudflare.config.ts`** into the mode switch above with one complete config per mode. Include Worker name, `BETTER_AUTH_URL`, D1/KV IDs, Hyperdrive IDs, queue/DLQ names, Workflow name and a non-secret `DEPLOYMENT_ENV` text binding. Keep `domains` unset for now and enable `workers.dev` for the deployed modes. Throw on an unknown or missing mode; never fall back to production resources.
2. **One source of truth for names.** Add a small environment/resource-name module used by both config and runtime for queue and Workflow names. Update `src/imports.ts`, `src/event-outbox.ts`, `src/reports.ts`, `src/env.d.ts`, tests and helper scripts.
3. **Secrets are bindings, not values.** Declare `BETTER_AUTH_SECRET` and `CONFIRMATION_HMAC_KEY` with `bindings.secret()`. Keep `BETTER_AUTH_URL` as a per-mode text value.
4. **Explicit npm scripts:** `dev` uses `cf dev --mode dev`; `build:staging`, `build:production`, `deploy:staging`, `deploy:production` use explicit `--mode`; CI uses `cf build --mode ...` and `cf deploy --prebuilt --mode ...`. Document the exact commands; no routine bare `cf deploy`.
5. **Local env files:** keep `.dev.vars` and `.env` git-ignored. Local dev uses local Miniflare resources and dev Neon connection strings in `.env`; it never points at staging or production IDs. Test mode uses no deployed IDs and only local bindings/placeholders.
6. **Operator scripts:** update `set-dev-hyperdrive-env.mjs`, `set-test-password.mjs`, `set-connector-password.mjs`, migration and eval scripts to take an explicit environment, verify the target host belongs to that Neon project/branch, and never print secrets.
7. **Config tests:** evaluate every mode and assert that staging and production have distinct Worker names, `BETTER_AUTH_URL` origins, D1 IDs, KV IDs, Hyperdrive IDs, queue/DLQ names and Workflow names; dev and test use no deployed resource IDs; runtime dispatch matches config; no secret value appears in source or examples; no custom domain is declared while deferred.

## 6. Secrets and access control

### Worker runtime secrets

Each deployed Worker gets its own independent values of:

- `BETTER_AUTH_SECRET`
- `CONFIRMATION_HMAC_KEY`

Set them outside Git, for example in the owner's terminal:

```text
cf workers secrets update BETTER_AUTH_SECRET --worker <worker-name>
cf workers secrets update CONFIRMATION_HMAC_KEY --worker <worker-name>
```

or via a protected CI job with stdin. Never paste values into chat or commit them. Rotating `BETTER_AUTH_SECRET` signs users out; rotating `CONFIRMATION_HMAC_KEY` invalidates pending sealed confirmations. Local dev secrets live only in git-ignored `.dev.vars`. Production owner URLs and production Cloudflare tokens are not stored on developer machines unless needed for an approved operation.

### CI and GitHub

- GitHub Environments `staging` and `production`.
- `production` requires reviewer **`https://github.com/Muhammad3Mehboob`** and restricts deployment to the protected branch.
- Production deploy waits for explicit approval by `https://github.com/Muhammad3Mehboob`.
- CI uses least-privilege Cloudflare API tokens split by environment, stored as environment secrets.
- The Anthropic eval key belongs to an eval-only workspace and is used only by the staging eval job.
- `TEST_DATABASE_URL` and `TEST_CONNECTOR_DATABASE_URL` are test-only credentials.
- Production migration credentials, if CI runs migrations, exist only in the protected production environment.
- No secret is exposed to untrusted pull requests or test/build-only jobs.

## 7. CI/CD, migrations and release safety

1. **Pull requests and commits:** install from lockfile, typecheck, architecture check, full tests against the isolated CI test Neon branch, failing if any required test is skipped. No deploy.
2. **Main branch:** build staging and production Build Outputs from the same committed SHA and lockfile (`cf build --mode staging`, `cf build --mode production`). Cloudflare records the mode in each Build Output, so a staging build cannot be deployed as production; build both from the same commit and promote the recorded production artifact. Deploy staging with `cf deploy --prebuilt --mode staging`.
3. **Migrations:** apply D1 and Neon migrations to staging before staging deploy. Production migrations run only in the approved production job. Use expand/contract migrations so the previous Worker remains compatible during rollout and rollback.
4. **Cross-tenant tests on staging before every production release (required gate):**
   - Before every production release, CI runs the full DB-backed cross-tenant suite using the staging configuration.
   - It uses a disposable Neon branch created from the existing project's `step-18-staging` branch (a child of `step-17`), with the staging migrations and staging connector role. It never runs destructive tests against the live staging database and never touches production.
   - The suite must prove companies cannot read or change each other's data, including shared/enterprise routing and row-level security.
   - If any cross-tenant test fails, is skipped, or cannot run, production approval is blocked. There is no override for a tenant-isolation failure.
   - A read-only smoke check against the deployed staging Worker confirms it uses staging bindings and rejects production tokens.
5. **Staging release gates:** run the full test suite, the staging cross-tenant gate, and the verification/review checks. Automated Anthropic eval is recorded as **"not run (cost)"** (never passed). Instead, run a full manual eval pass (all 30 prompts, claude.ai/Desktop + ChatGPT) against staging; record results for the release commit. Block production unless manual results are recorded for that release commit and the pass rate has not dropped from the recorded baseline; manual approval by `https://github.com/Muhammad3Mehboob` still required.
6. **Production promotion:** `https://github.com/Muhammad3Mehboob` approves the protected production deployment; CI deploys the already-built production Build Output with `cf deploy --prebuilt --mode production`. No automatic production deploy.
7. **Post-deploy verification:** confirm the deployed version matches the approved build, the `workers.dev` URL serves `/mcp`, sign-in metadata uses the production origin, one read MCP call succeeds as a test user, and logs/traces show the expected environment. Then watch errors, latency and queue/Workflow health.
8. **Rollback:** deploy the previous Worker version through Cloudflare versions/deployments, or use platform rollback/gradual-deployment controls where configured. Roll back code only while the database remains backward-compatible; otherwise fix forward or restore a backup under an explicit data-loss decision. Never roll back by deleting queues, Workflow instances, D1 databases or Durable Object state.

Later step-18 instructions add `REVIEW.md`, updated `VERIFICATION.md` for the released commit, the manual cross-client plan and a rollback rehearsal.

## 8. Provisioning and implementation order

1. Owner approves this plan. No implementation before approval.
2. Owner creates the Neon branches/resources: in the existing Neon project, create `step-18-dev`, `step-18-staging` and `step-18-test` as child branches of `step-17`; create a separate new production Neon project with a `production` branch. Supply non-secret resource IDs. Secrets stay in the owner's terminal/local env files/password manager.
3. Agent provisions staging Cloudflare resources (D1, KV, queues, Hyperdrive via owner-created configs), applies migrations, and records IDs in the staging profile.
4. Agent implements the mode config, environment-aware queue/Workflow code, tests, npm scripts and updated operator scripts.
5. Run typecheck, architecture check, full local/test suite against the test Neon branch, and local dev smoke tests.
6. Owner sets staging Worker secrets. Agent deploys staging with explicit mode and verifies the `workers.dev` URL, auth, and bindings.
7. Provision production D1, KV, queues and Hyperdrive; apply D1/Neon migrations under approval.
8. Owner sets production Worker secrets and configures GitHub Environments with `https://github.com/Muhammad3Mehboob` as production reviewer.
9. Add CI/CD gates and protected environments. Deploy production only after staging gates pass and `https://github.com/Muhammad3Mehboob` approves; verify and record evidence.
10. Update operational notes in the step folder for environment commands, secret ownership, `workers.dev` addresses, migrations and rollback. Do not edit `README.md`.

## 9. Manual tasks for the owner

These are tasks you must do yourself; the agent must not create paid resources, enter payment details, handle secret values in chat, or approve production on your behalf.

1. **Approve this plan.** Tell me if any decision in section 1 should change; only then will I implement anything.
2. **Create the Neon projects and branches in Neon.** In the existing Neon project (the one that already contains `step-17`), create `step-18-dev`, `step-18-staging` and `step-18-test` as child branches of `step-17`. Create a separate new production Neon project with a `production` branch. Give each branch both shared/enterprise databases (`neondb`, `stockroom_enterprise`). Put owner connection strings only into git-ignored local env files or protected GitHub environment secrets, never into chat. Ensure staging/test/dev are not children of the production branch and contain no production data.
3. **Run Hyperdrive creation in your terminal.** Run the four `cf hyperdrive create` commands with the Neon connection strings (staging shared/enterprise and production shared/enterprise), caching disabled, and give me only the resulting IDs. Do not share passwords.
4. **Set Worker secrets in your terminal.** Generate independent values for staging and production, then run `cf workers secrets update BETTER_AUTH_SECRET --worker <name>` and `cf workers secrets update CONFIRMATION_HMAC_KEY --worker <name>` for each deployed Worker. For local dev, create git-ignored `.dev.vars` with local-only values. Do not paste any value into this chat.
5. **Configure GitHub as repository admin.** Create the `staging` and `production` environments, add `https://github.com/Muhammad3Mehboob` as a required reviewer for `production`, restrict production deploys to the protected branch, and add the least-privilege Cloudflare API token, account ID, eval-only Anthropic key, test DB URLs, and any CI migration credentials as environment secrets. Enable branch protection on `main`.
6. **Handle billing and plan decisions.** Confirm the Cloudflare and Neon plans you want, set budget/usage alerts in the dashboards, and accept any paid upgrade before it is used. Never let the agent upgrade a plan or enter payment details.
7. **Run owner-only secret/migration commands when needed.** If a production migration needs an owner Neon URL, run it yourself in your terminal or approve the protected CI job.
8. **Approve production deployments.** When staging checks pass, review the release and approve the production environment deployment as `https://github.com/Muhammad3Mehboob`.
9. **Later, if you decide to add a custom domain:** buy the domain, make its zone active in the same Cloudflare account, and tell me so the plan/config can be updated. Until then this is not required.
10. **Final manual checks and Git.** When later instructions ask, connect Claude/ChatGPT to the `workers.dev` URLs and complete the client sign-in yourself (the agent never types passwords). Review and commit/tag/push in GitHub Desktop; the agent never commits or pushes.

## 10. Possible costs

Prices and free allowances change. This table follows the bootcamp's [Costs and cleanup](../docs/costs-and-cleanup.md) (checked November 27, 2026); verify each official pricing page before upgrading or launching paid traffic.

| Item | What this plan adds | Likely cost at bootcamp/early-production size | What can increase it |
|---|---|---|---|
| Domain and DNS | No domain now; `workers.dev` addresses are free | **$0 now** | Optional later: a `.com` is roughly **$10–$20 per year** (check renewal price); Cloudflare DNS and Custom Domains add no separate charge |
| Workers | 2 deployed Workers (staging, production); dev/test local | Usually $0 on Workers Free at this size | Exceeding free request/CPU limits; Workers Paid starts at about **$5/month** at current published pricing; paid features if free plan is insufficient |
| D1 | 2 remote auth databases | Usually $0 on Workers Free at this size | Free plan allows **10 D1 databases per account**; earlier bootcamp steps may already use the quota. Clean up graded-step databases or move to Workers Paid. Usage beyond free limits |
| Workers KV | 2 remote namespaces | Usually $0 on Workers Free | Writes/reads beyond daily free allowances |
| Queues | 8 queues (4 staging, 4 production) | Usually $0 on Workers Free at this size | Message operations beyond free allowances; paid plan |
| Workflows | 2 deployed Workflows | Usually $0 on Workers Free at this size; free-plan retention rules apply (verify for the 7-day approval wait) | Steps/instances/storage beyond free limits; longer retention or paid plan |
| Durable Objects | 2 SQLite-backed classes in each deployed Worker | Usually $0 on Workers Free at this size | Requests/storage beyond free limits; paid plan |
| Hyperdrive | 4 configs | Usually $0 on Workers Free with limited daily use | Daily query limit; over it queries fail until 00:00 UTC on free; paid plan |
| Workers AI | Embeddings binding in both Workers | Likely within the daily free Neurons allowance at low volume | Ingest/search/eval volume beyond free Neurons; Workers Paid plus usage charges |
| Neon | 2 Neon projects and 4 Step 18 branches total (existing project: `step-18-dev/staging/test` as children of `step-17`; separate prod project: `production`) | Likely $0 on Neon Free for this bootcamp; check project/branch/compute/storage limits in the existing project | Free branch/project/storage/compute limits; production needing longer retention, more storage, higher compute or no scale-to-zero cold starts → paid Neon plan |
| **Anthropic API (evals)** | Eval run on staging before every production release | **A few cents to a few dollars per run**, depending on model and eval count | More releases/evals or larger models; use an eval-only key with a budget. This cost applies even without a custom domain. |
| GitHub Actions | Tests, builds, staging deploy and cross-tenant gate | Usually $0 for a public repo; private repos use included minutes | Private-repo minutes beyond the included allowance |
| Claude/ChatGPT | Testing in the target clients | Existing plans/subscriptions, no new server charge | Existing plan limits or workspace requirements |

**Practical budget:** likely **$0–$5/month** in new Cloudflare/Neon charges at small scale, plus existing Claude/ChatGPT subscriptions and a small Anthropic eval bill per production release. No domain purchase is needed now. The main upgrade trigger is the Cloudflare D1 database limit (possibly forcing Workers Paid or cleanup), followed by Workers Paid limits, Workers AI overage and Neon paid features. Set dashboard budget/usage alerts before deploying and clean up only resources that are no longer needed and no longer awaiting grading.

## 11. Acceptance checks

- [ ] Config test proves staging and production have distinct Worker names, `BETTER_AUTH_URL` origins, D1 IDs, KV IDs, Hyperdrive IDs, queue/DLQ names and Workflow names; dev/test have no deployed resources; no custom domain is declared.
- [ ] `cloudflare.config.ts` leaves `domains` unset and keeps the staging and production `workers.dev` origins in `BETTER_AUTH_URL`; no custom domain is attached.
- [ ] Typecheck, architecture check and full tests pass in test mode with no skipped DB tests; local dev uses only local Miniflare resources and the dev Neon branch.
- [ ] Staging and production each serve `/mcp` on their `workers.dev` URLs with correct OAuth metadata; tokens do not cross environments.
- [ ] Staging cross-tenant tests pass on every release candidate and block production on failure, skip or missing staging configuration.
- [ ] Imports/events queues, sales-report Workflow and both Durable Objects work in staging using only staging bindings; production uses only production bindings.
- [ ] No secret appears in Git, examples, config, build output or logs.
- [ ] Production deployment requires approval from `https://github.com/Muhammad3Mehboob`; rollback is rehearsed.
- [ ] Staging evals and verification pass for the released commit before production.
- [ ] Existing step-17 resources and earlier steps remain unchanged and reachable.

## 12. Risks and notes

- **Account-global names:** queue and Workflow names cannot be reused across environments; hard-coded runtime constants must be refactored before creating staging resources.
- **Build promotion:** Cloudflare Build Output records the mode, so staging and production artifacts are built separately from the same commit and the approved production artifact is promoted prebuilt.
- **Stateful resources:** never rename Durable Object exports or Workflow names in a routine release; roll back code only if database and state remain compatible.
- **Custom domain deferred:** adding a custom domain later changes the origin and forces clients to reconnect, because OAuth tokens are tied to the old `workers.dev` address. Until a domain is added, step 18's custom-domain item remains deferred.
- **Cross-tenant test data safety:** run the gate on a disposable branch cloned from staging, not against the live staging database or production.
- **AI binding:** Workers AI is account-level; only D1, KV, Neon, Hyperdrive, Queues, Workflows and Durable Objects are separated per environment.
- **Cost controls:** free-tier limits apply per account, not per environment. Check D1 database count and Workers AI/Neon usage before provisioning.

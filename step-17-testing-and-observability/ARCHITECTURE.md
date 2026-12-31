# Architecture (step 17)

This file states the server's structural rules (the control points the code must satisfy). The automated check is `scripts/check-architecture.sh`. When a rule and the code disagree, decide which is wrong before changing either; never bend a rule to fit a change in the same commit.

## Modules / boundaries (current code)

- `src/index.ts` — Worker entry and MCP server wiring (registers tools/resources/prompts, auth/context resolution, request handling).
- `src/tenant.ts` — tenant context resolution + tenant-scoped DB transaction helper (`forTenant` / `set_config`), and tenant naming helpers (KV keys / Durable Object names).
- `src/db.ts` — pg client creation / connection close helpers.
- `src/tenant-router.ts` — picks the Hyperdrive binding / client for the resolved tenant.
- `src/auth.ts`, `src/auth.generate.ts` — Better Auth config / schema generation.
- `src/embeddings.ts` — embedding provider selection (Workers AI / test embedder).
- Domain/tool logic modules (e.g. `sales.ts`, `imports.ts`, `reports.ts`, `retrieval.ts`, `settings.ts`, `event-outbox.ts`, `playbook.ts`, `policy-*.ts`, `scopes.ts`, `safety.ts`, `observability.ts`, `audit.ts`, etc.) — business logic, called by the entry/wiring; they receive deps (tenant db, kv, queues, workflow, env values) as arguments.
- `widgets/` — MCP App widget source (UI). `widgets-dist/` is build output.
- `scripts/` — Node/CLI scripts (migrations, evals). `tests/` — Vitest tests.

## Rules (decided)

### Rule 1 — tenant transaction / tenant setting (ACCEPTED)
- Only `src/tenant.ts` may open a tenant-scoped transaction and issue `begin`/`commit`/`rollback` for tenant data, and only `src/tenant.ts` may call `set_config('app.tenant_id', ...)`.
- `src/db.ts` and `src/tenant-router.ts` may create and close connections/clients only; they must not open transactions or set the tenant.
- Every tenant-data DB access goes through the tenant transaction helper (`forTenant` / `runTenantTransaction`) so RLS is set per transaction.

### Rule 2 — KV keys and Durable Object names (ACCEPTED, strict)
- Only `src/tenant.ts` may build tenant-scoped KV keys and Durable Object names (via `tenantKey` / `tenantObjectName` or other tenant helpers that produce the same names).
- No other module may construct strings like `org:${orgId}:...` for keys/names or pass an inline-constructed tenant name to `getByName(...)`.
- Known current violations (to fix as a separate change, not by weakening this rule): `src/index.ts` builds DO names inline at the CompanyState/UserState `getByName(...)` sites noted in review; fix by adding/using `src/tenant.ts` helpers that produce **exactly the same names** and a test proving it.

### Rule 3 — secrets / env reads (ACCEPTED, limited)
- Only `src/index.ts`, `src/auth.ts`, and `src/auth.generate.ts` may read secrets from `env`.
- `src/embeddings.ts` may read only `EMBEDDER` and the `AI` binding (binding selection), nothing else.
- No other module reads secrets or `process.env` / env secret values; domain/tool modules receive values as arguments.

### Rule 4 — database driver (`pg`) imports (ACCEPTED, changed)
- Only `src/db.ts` may import `pg` values at runtime.
- Only `src/tenant.ts`, `src/tenant-router.ts`, and `src/index.ts` may use `import type` from `pg`.
- No other `src/` file and no `widgets/` file may import `pg` at all (no runtime import, no type import, no `require('pg')`, no dynamic `import('pg')`).

### Rule 5 — tenant identity in tool input schemas (ACCEPTED)
- No MCP tool *input* schema may declare `orgId`, `userId`, or `tenantId`; tenant identity comes only from the verified context.
- Internal queue/workflow envelope schemas and tool *output* schemas may carry these fields where needed.

## How to check

```bash
bash scripts/check-architecture.sh
```

The script fails (non-zero) on any violation, and also fails if a required folder is missing or a search cannot run. It reports `RULE`, file, and line for each violation.

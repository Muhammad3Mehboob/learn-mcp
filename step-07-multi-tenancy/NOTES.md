https://learn-mcp-step-07.mehboobmuhammad125.workers.dev/mcp

# Step 07: Multi-tenancy — Notes

> Deployed 2026-12-18 with `npm run deploy`. Version ID
> `ff01c34c-fbba-4ef7-997b-dec01f9624f9`. Bindings: `DB` (D1 auth), `HYPERDRIVE`
> (shared `neondb`), `HYPERDRIVE_ENTERPRISE` (dedicated `stockroom_enterprise`),
> `SETTINGS_KV`. Root and OAuth metadata returned 200. The Worker had **no
> secrets** at deploy time; `BETTER_AUTH_SECRET` was set afterwards by the
> learner in their own terminal, never in chat.
>
> To see which database holds a company's rows, run
> `npm run check:tenants -- <org-id> [<org-id> ...]`. It reads owner URLs from
> the git-ignored `.env.tenants`, never prints them, and reports `orders` and
> `company_settings` rows per Hyperdrive binding. The `tenants` row in D1 shows
> the binding chosen per company.

## What this step added

- **Tenant context and routing.** `resolveTenantContext` builds
  `{ orgId, userId, role, tier, databaseBinding }` from the verified token plus
  the current D1 `member` and `tenants` rows on every request. `src/tenant-router.ts`
  picks `HYPERDRIVE` (shared) or `HYPERDRIVE_ENTERPRISE` (dedicated
  `stockroom_enterprise`) and opens one request-scoped `pg.Client`. No tool knows
  the tier.
- **Forced RLS.** Business tables plus `public.company_settings` are
  `ENABLE` + `FORCE` row-level security, policy `org_id = current_setting('app.tenant_id', true)`.
  The connector has no `BYPASSRLS`, no `DELETE` and no `TRUNCATE`. Hyperdrive
  caching is off on both configs.
- **Per-company settings.** `migrations/0008_company_settings.sql` stores
  `currency`, `fiscal_year_start_month` and `sales_threshold_cents`. Reads use
  the KV key `org:<orgId>:settings` from `tenantKey(ctx, "settings")` with a
  300-second TTL, then Neon inside `forTenant`. Corrupt cache values are deleted;
  updates clear the key and a failed clear writes the saved value back and raises
  a recoverable error.
- **Company lifecycle tools.** `list_my_companies`, `get_company_settings`,
  admin-only `update_company_settings`, `invite_member` and `remove_member`.
  All are strict schemas with no org/user ID input, correct annotations, and
  `cacheScope: "private"` on caller-dependent results. Members get
  `Forbidden: <tool> requires the admin role.` rather than a write.
- **Adapter writes.** The organization plugin's endpoints need a browser session,
  so the admin tools call `getOrgAdapter(await auth.$context)` through
  `resolveOrgAdapter` inside the tenant context and do their own admin check.
- **Invitation page.** `GET|POST /accept-invitation` requires a Better Auth
  browser session, a verified email matching the invitation (case-insensitive),
  a pending unexpired invitation, and an existing organization. Acceptance is a
  `pending → accepted` compare-and-set followed by membership creation, with a
  rollback if the membership write fails.
- **No email is sent by the server.** This limit, and the verified matching-email
  rule that replaces the email link, are recorded in `TENANCY.md`.

## Company SSO: how this differs from step 4, and two companies

### What step 4 did

Step 4 installed and registered `@better-auth/sso` and created the `ssoProvider`
table in D1, but **no provider was registered** and no real IdP was connected.
Its notes explained the two layers: SSO answers *who is this person?* at the
identity provider, while the connector's OAuth flow answers *what may this
person do and for which company?* at our authorization server. Membership and
role still came from our own hooks and invitations; nothing provisioned a
company membership from an IdP.

### What step 7 adds

- One company's OIDC provider is linked to its **organization** by an admin on
  the signed-in `/link-sso-provider` page. The organization comes from the
  session (checked against the D1 `member` row for `admin`), never from the
  form. The plugin's own `/sso/register` endpoint needs a browser session, so a
  connector-token tool cannot call it; this is why it is a page, not a tool.
- `sso({ organizationProvisioning: { defaultRole: "member" } })` makes the
  plugin create a `member` row in the linked organization on a successful OIDC
  callback, skipping when the user is already a member or has a pending
  invitation.
- `trustedOrigins` is derived from registered issuers, so the IdP origin is
  trusted only because this company's admin registered it.
- The sign-in page now has a "Sign in with company SSO" email form that posts to
  `/api/auth/sign-in/sso`, which routes by email domain.

Authorization is unchanged: SSO proves identity; our server re-checks D1
membership and role on every request and puts `ORG_CLAIM` into the token only
after the user chooses a company.

### When someone belongs to two companies

- Every new user gets a personal company with `admin` from the
  `user.create.after` hook. An SSO staff member also gets `member` in the
  company whose IdP they used, so they usually belong to **two** companies.
- On sign-in, `postLogin.shouldRedirect` sees more than one membership and sends
  them to `/select-organization`. The company they pick becomes `referenceId`
  and then the `ORG_CLAIM` in the access token. `session.activeOrganizationId`
  comes from a membership lookup and is not a reliable selector with several
  rows, so the selection page is the authoritative choice.
- No tool can switch company: `list_my_companies` lists both and tells the user
  to disconnect and reconnect to work in the other one.
- The admin linking a provider must select a company first if they admin more
  than one; otherwise `/link-sso-provider` returns 403 rather than guessing.
- We use provider-bound linking, not email-domain auto-provisioning, so a domain
  shared by two companies does not make the target ambiguous.

## Evidence

- `npm run typecheck` passes.
- The bootcamp README says `test/tenancy/`, but this repo's test folder is
  `tests/`; the suite is in `tests/tenancy/` and `npm test` runs it (17 files).
- Mutation proof on the throwaway test branch only: removed the `org_id = $1`
  WHERE from `answer_business_question`'s `order_detail` query and neutralized
  the `orders` RLS policy — `npx vitest run tests/tenancy` failed 2/18 tests,
  including `company B leaked into a result: org-xt-b`. Restored both; the
  recorded policy matched exactly and 18/18 plus 226/226 passed again.
- There is no dedicated test database, so company B's data-plane checks run on
  the single test branch and its dedicated binding is verified at the router
  layer. The limit and the steps to enable a real one are in `TENANCY.md`.
- `npm test` passes: 17 files, 226 tests. The new `tests/tenancy/` suite adds 18
  cross-tenant tests (guessed IDs, note/resource URIs, KV keys, WHERE-free
  queries under RLS, company switching, removal/demotion, shared vs dedicated
  routing); all attempts to reach company B fail. New files also cover settings (KV key/TTL,
  cache invalidation, RLS transaction, schema validation, admin 403),
  organization operations (list, invite, remove, last-admin/self rules,
  preview/accept rules, annotations), SSO (strict link input, derived trusted
  origins, admin-organization lookup, registration body, escaped pages) and the
  unauthenticated accept and SSO-link routes.
- `npm run migrate:tenants` applied migration 0008 to the shared and dedicated
  production databases; `tests/globalSetup.ts` applies it to the test branch.
- Cross-tenant coverage: guessed filters and missing `WHERE` clauses are blocked
  by RLS, admin tools refuse members, and a removed or demoted member loses
  access on the next request.
- The server sends no email, so no provider credentials or secrets were added.

## Setup for instruction 8 (done 2026-12-18)

- `alice@stockroom.test`: user `FagtLZ2lKYhawy0K8XxODifax5RwMlMk`, company
  `c33f70a4-f797-4c01-9c90-3ad2c570bc44` ("A-BOOK's Organization"), admin,
  shared tier on `HYPERDRIVE` (`neondb`).
- `ben@stockroom.test`: user `tRWkOwijr8F8F8uIxCrtBXb6tOthFhVg`, company
  `a98c3b08-a28d-4719-9af0-653f157b955d` ("Muhammad's Organization"), admin,
  enterprise tier on `HYPERDRIVE_ENTERPRISE` (`stockroom_enterprise`); also a
  member of Alice's company, so he belongs to two companies.
- `emailVerified` was left at 0 for both users: the second membership was added
  directly in D1, so no signed-in invitation acceptance was needed.
- Seeding read owner URLs from the git-ignored `.env.tenants` and never printed
  them. `npm run check:tenants -- <both org IDs>` showed 20 orders for Alice's
  org under `HYPERDRIVE (neondb)` and 20 for Ben's org under
  `HYPERDRIVE_ENTERPRISE (stockroom_enterprise)`; no settings rows yet.

## Deployed company-picker fix

- Symptom: once deployed, a user in two companies (Ben) returned to the picker
  instead of continuing OAuth.
- Cause: the picker posted the verified organization but redirected back to
  `/api/auth/oauth2/authorize?<signed query>`. That re-ran
  `postLogin.shouldRedirect`, which sees two memberships and redirects to the
  picker again. The OAuth plugin's continuation endpoint was not used.
- Fix: the picker now POSTs to `/api/auth/oauth2/continue` with
  `{ postLogin: true, oauth_query: <signed query> }` and follows the returned
  URL. The `POST /select-organization` membership check is unchanged, so the
  company still comes only from a verified D1 membership.
- HTML responses now send `Cache-Control: no-store`, because a stale edge copy
  of the old picker was served immediately after the first deploy.
- `tests/select-organization.test.ts` covers the continuation contract and the
  no-store header. `npm test`: 18 files, 230 tests passing; `npm run typecheck`
  passes. Redeployed; version `e9de6283-d849-448b-a6c3-4bb9fe678b35`.
- `cf tail` is not a command in this CLI; the equivalent is
  `npx cf observability tail --worker learn-mcp-step-07`. Two live tails were
  connected during retries but reported no matching events (the service says
  live tail follows observability settings and may be sampled), so the root
  cause was confirmed from the OAuth plugin's code and the failing test.

## Reflection

- What I learned: the company and role must come from the verified token and D1 on every request, with forced RLS, a request-scoped client and a tier-aware router keeping one server safe for many companies; identical seeded data can make a cross-company check inconclusive, so a unique fixture is needed.
- What was hard and how I got past it: the deployed company picker looped because it resumed at `/authorize` instead of `/oauth2/continue`; a failing test and the OAuth plugin code identified the cause, and D1 membership rows, `npm run check:tenants` and a Ben-only order confirmed which company and database each call reached.
- What I will learn next on my own: attaching a real company OIDC provider through the signed-in `/link-sso-provider` page, and carrying the same tenant context into step 8's pgvector search so answers cite only the caller's company.

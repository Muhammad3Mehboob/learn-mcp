ID: 9
TITLE: link company OIDC provider to organization
STAGE: green
DATE_ISO: 2026-12-18
SURFACE: agent
MODEL: hy4-flash-free (provider: opencode)
FEATURE: step-07-multi-tenancy
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: Implement company OIDC SSO linking and explain step 4 differences and two-company behavior
LABELS: ["step-07", "sso", "oidc", "better-auth", "organization", "multi-tenancy"]
LINKS:
  SPEC: step-07-multi-tenancy/README.md (company lifecycle/SSO)
  TICKET: null
  ADR: step-07-multi-tenancy/TENANCY.md
  PR: null
FILES_YAML:
  - step-07-multi-tenancy/src/auth.ts (modified: organizationProvisioning member role, dynamic trustedOrigins)
  - step-07-multi-tenancy/src/sso.ts (created: link input, admin lookup, register call, pages)
  - step-07-multi-tenancy/src/index.ts (modified: SSO sign-in form, /link-sso-provider GET/POST, metadata, org-page link)
  - step-07-multi-tenancy/tests/sso.test.ts (created)
  - step-07-multi-tenancy/tests/accept-invitation-route.test.ts (modified)
  - step-07-multi-tenancy/tests/mocks/sso-mock.ts (modified: retain plugin options)
  - step-07-multi-tenancy/TENANCY.md (modified: SSO linking, step 4 difference, two-company behavior)
  - step-07-multi-tenancy/NOTES.md (modified: same explanation)
TESTS_YAML:
  - npm run typecheck (passed)
  - npm test (15 files, 208 tests passed)
PROMPT_TEXT:
Using Better Auth's SSO plugin, link one company's OIDC identity provider to its organization, so staff who sign in through it land in that company with the member role. Explain how this differs from the step 4 SSO setup and what happens when someone belongs to two companies.

RESPONSE_TEXT:
Enabled sso({ organizationProvisioning: { defaultRole: "member" } }) so the plugin provisions a member row in the linked organization on a successful OIDC callback, and added a trustedOrigins function that derives IdP origins from registered ssoProvider issuers. Created src/sso.ts with a strict LinkSsoProviderInput, an admin-organization lookup that reads the session's active org and checks the D1 member role, a wrapper calling auth.api.registerSSOProvider with organizationId from the session, and escaped HTML pages. Added GET/POST /link-sso-provider to src/index.ts because the plugin's /sso/register endpoint needs a browser session, not the connector token; added a "Sign in with company SSO" form to the sign-in page, a link on the organization page, and root metadata. Updated the Workers SSO mock to retain plugin options so the configuration is testable. Documented in TENANCY.md and NOTES.md: step 4 only registered the plugin and created the ssoProvider table without a real provider, provisioning or UI; step 7 links a provider to an organization as member, while the server still checks membership/role each request and sets ORG_CLAIM only after the user chooses a company. With two companies (personal admin org plus SSO member org) postLogin redirects to /select-organization; no tool switches company. No real IdP credentials were available, so no provider row was inserted; the admin page is ready for one. Typecheck passes and the full suite passes with 208 tests in 15 files. Nothing committed, pushed or deployed.

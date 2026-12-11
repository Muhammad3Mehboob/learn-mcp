## Live /mcp URL

https://learn-mcp-step-04.mehboobmuhammad125.workers.dev/mcp

---

## SSO (single sign-on) — optional, not yet connected to a real IdP

The `@better-auth/sso` plugin is installed and registered in `src/auth.ts` alongside `jwt()`, `mcp()`, `cimd()`, and `organization()`. It adds a `ssoProvider` table to the D1 migration (`migrations/0001_better_auth_initial.sql`) with these columns:

| Column | Meaning |
|--------|---------|
| `id` | primary key |
| `issuer` | IdP issuer URL (OIDC) or SP entity ID (SAML) |
| `oidcConfig` | JSON blob with OIDC client config |
| `samlConfig` | JSON blob with SAML SP config |
| `userId` | the user who registered this provider (not null) |
| `providerId` | unique handle for this provider |
| `organizationId` | optional — links the provider to a company |
| `domain` | email domain, e.g. `acme.com`, used to route sign-ins |

### How SSO and OAuth sign-in fit together

SSO and the connector's OAuth sign-in are **two different layers** that compose:

1. **OAuth (MCP authorization)** — This is the connector-level flow. When Claude or ChatGPT adds your server, it runs OAuth 2.1 authorization code + PKCE against your Better Auth authorization server (`mcp()` plugin). The result is an MCP access token bound to your server's `resource` URL, with an `orgId` claim (`customAccessTokenClaims`) that says which company the user is acting in.

2. **SSO (identity provider)** — This is the user-level authentication step *inside* OAuth. Instead of entering an email/password on your `/sign-in` page, the user is redirected to their company's IdP (Okta, Microsoft Entra ID, etc.) over OIDC or SAML. The IdP proves who they are (multifactor auth included), then sends them back to your sign-in server with an identity assertion. Better Auth maps that identity to a `user` row (creating one if needed) and to an `organization` membership, then proceeds with the normal OAuth consent and token issuance.

In short: **SSO answers "who is this person?" at the IdP; OAuth answers "what may this person do for which company?" at your MCP authorization server.** The same access token carries both answers.

### What remains to connect a real IdP

- Add the IdP's origin to `trustedOrigins` (required for OIDC discovery).
- Register a provider via `authClient.sso.register({ providerId, issuer, domain, oidcConfig })` or define it in `defaultSSO` in code.
- Set the IdP's redirect URI to the value returned by registration.
- Enable `domainVerification` if you want domain ownership proof before sign-ins are allowed (recommended for customer-facing SSO).
- Staff sign in via `authClient.signIn.sso({ email: "staff@acme.com" })` — Better Auth routes to the right provider by email domain.

---

## Enterprise-Managed Authorization (EMA) vs SSO

| | SSO (@better-auth/sso) | Enterprise-Managed Authorization (EMA) |
|---|---|---|
| **What it is** | A Better Auth plugin: your users sign in through their company's IdP (OIDC/SAML). | An MCP extension: the enterprise IdP is the authoritative access-decision maker for which MCP servers employees may use. |
| **Who decides access** | Your sign-in server decides (via roles, membership, `customAccessTokenClaims`). The IdP only proves identity. | The enterprise IdP decides access policy (group membership, role, conditional access). Your server only validates the token. |
| **Token type** | OAuth access token (JWT) issued by your authorization server after OAuth consent. | ID-JAG (Identity Assertion JWT Authorization Grant) issued by the IdP, exchanged for an MCP access token at your token endpoint via JWT bearer grant. |
| **Consent screen** | Yes — the user consents per connector. | No — the IdP has already decided; no per-server consent. |
| **Revocation** | Revoke sessions/refresh tokens in your database. | Revoke at the IdP; takes effect immediately across all MCP clients. |
| **Better Auth support** | Yes — `@better-auth/sso` plugin, ^1.7.30. | **No** — Better Auth does not accept ID-JAGs. |

### What our auth server would need to accept an ID-JAG

Per the MCP Enterprise-Managed Authorization specification and the MCP docs:

1. **Validate the ID-JAG** — check its JWT signature against the enterprise IdP's published JWKS endpoint, and verify `iss`, `aud`, and `exp`.
2. **Map claims** — the ID-JAG carries a `sub` (primary stable identifier) and optionally an `email`. Map `sub` to a user in your database; fall back to `email` for linking pre-existing accounts.
3. **Map to organization** — determine which company the employee belongs to (from IdP group/role claims or your own mapping), then set that as the `orgId` in your access token.
4. **Issue your own MCP access token** — sign it with your `jwt()` plugin keys, bind it to your `resource` URL, and include the `orgId` claim via `customAccessTokenClaims`.

### Decision: do not build EMA/ID-JAG support

Better Auth does **not** support ID-JAG validation. The MCP server support table in the specification lists Cloudflare's `workers-oauth-provider` (experimental `enterpriseManagedAuthorization` option since v0.7.0) and FastMCP (beta), but not Better Auth. Per AGENTS.md ("build it only if it does"), EMA/ID-JAG acceptance is **out of scope** for this step. SSO via `@better-auth/sso` is the supported path for company-based sign-in.

---

## Project defence (not yet recorded)

Up to five minutes: it works, one tool end to end, one tenant-isolation decision, one change you made. See SUBMITTING.md section 10.

---

## References

- Better Auth SSO plugin: https://better-auth.com/docs/plugins/sso
- Book field guide F3: https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/field-guide-securing-connectors/#f3-better-auth-from-zero
- MCP Enterprise-Managed Authorization: https://modelcontextprotocol.io/extensions/auth/enterprise-managed-authorization

---

## Practice answers

Practice: 1 B, 2 C, 3 D, 4 A, 5 B, 6 C, 7 A, 8 D, 9 C, 10 A, 11 B, 12 D, 13 C, 14 B, 15 A

---

## Reflection

I learned how OAuth 2.1 authorization works for MCP servers, including how Better Auth acts as both the authorization server and resource server, how to scope data per-user using KV key prefixes, and how CIMD and DCR client identification work for Claude and ChatGPT connectors.

The hardest part was debugging the consent flow — the consent endpoint returns `{ redirect: true, url: "..." }` not `{ redirect_url }`, the `oauth_query` is the entire `location.search` not a named parameter, and the `ZodLazy is not a constructor` error from duplicate Zod copies. I overcame these by reading the Better Auth source code directly, fixing the HTML pages to use `location.search.slice(1)`, aliasing `zod/v4` to `zod` in wrangler.jsonc, and carefully tracing each redirect through the OAuth flow.

Next I plan to learn more about how row-level security works in Neon with Hyperdrive, how to build generative UI widgets with MCP Apps, and how to implement billing with Stripe in test mode for multi-tenant MCP servers.
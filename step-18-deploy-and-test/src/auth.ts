import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins";
import { mcp, requireMcpAuth } from "@better-auth/mcp";
import { organization } from "better-auth/plugins";
import { sso } from "@better-auth/sso";
import type { JWTPayload } from "jose";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { MCP_SCOPES } from "./scopes";

// Minimal structural type for the database operations used by auth hooks.
interface AuthDatabase {
  prepare(sql: string): {
    bind(...params: unknown[]): AuthDatabaseStmt;
  };
  batch?(statements: unknown[]): Promise<unknown>;
}
interface AuthDatabaseStmt {
  all<T = unknown>(): Promise<{ results: T[] }> | { results: T[] };
  first<T = unknown>(): Promise<T | null> | T | null;
  run(): Promise<unknown> | unknown;
}

// Namespaced claim for the organization the user is acting in.
// The user picks this at connect time via the postLogin org-selection page.
// If a token lacks this claim, the MCP resource server returns 403 with no fallback.
export const ORG_CLAIM = "https://learn-mcp.example.com/org";

/**
 * Origins trusted for SSO/OIDC discovery. Better Auth validates the IdP issuer
 * against trustedOrigins, and a company's IdP is only known at runtime from its
 * registered ssoProvider row. Read the issuer origins from D1 on demand, with
 * our own base URL always trusted. A failure (for example while generating the
 * schema before the table exists) simply contributes no extra origins.
 */
export async function ssoTrustedOrigins(
  db: AuthDatabase,
  baseURL: string
): Promise<string[]> {
  const origins = new Set<string>([baseURL]);
  try {
    const rows = await db
      .prepare("SELECT issuer FROM ssoProvider")
      .bind()
      .all<{ issuer: string }>();
    for (const row of rows.results ?? []) {
      try {
        origins.add(new URL(row.issuer).origin);
      } catch {
        // An invalid stored issuer is ignored, never trusted.
      }
    }
  } catch {
    // No ssoProvider table yet (schema generation) or a transient D1 error.
  }
  return [...origins];
}

/**
 * Shared Better Auth configuration. Both the Worker (createAuth) and the
 * schema-generation CLI (auth.generate.ts) use this so the migration can't
 * drift from the runtime config.
 *
 * @param db - D1 database at runtime, in-memory SQLite for schema generation
 * @param secret - BETTER_AUTH_SECRET
 * @param baseURL - BETTER_AUTH_URL
 */
export function createAuthConfig(
  db: AuthDatabase,
  secret: string,
  baseURL: string,
  cimdTransport?: ClientMetadataResourceFetch
) {
  return {
    database: db,
    secret,
    baseURL,
    // A company's IdP origin is only known from its registered provider row, so
    // trust is derived from the control-plane database on each request. SSO
    // issuer origins are trusted only for SSO routes, not for OAuth consent or
    // other auth endpoints (limits CSRF exposure from a compromised IdP origin).
    trustedOrigins: async (request?: Request) => {
      const origins = [baseURL];
      if (!request) return origins;
      try {
        const pathname = new URL(request.url).pathname;
        const isSsoPath =
          pathname === "/api/auth/sign-in/sso" ||
          pathname.startsWith("/api/auth/sso/") ||
          pathname === "/api/auth/sso";
        if (isSsoPath) {
          origins.push(...(await ssoTrustedOrigins(db, baseURL)).filter((o) => o !== baseURL));
        }
      } catch {
        // Ignore malformed request URLs; keep only the server origin.
      }
      return origins;
    },
    // `orgId` is server-owned (`input: false`): neither the user nor an OAuth
    // profile can write it. It is set by `user.create.after` (personal company)
    // and by `postLogin.consentReferenceId` (company chosen at connect time).
    user: {
      additionalFields: {
        orgId: {
          type: "string",
          required: false,
          input: false,
          returned: true,
        },
      },
    },
    session: {
      additionalFields: {
        activeOrganizationId: {
          type: "string",
          required: false,
        },
      },
    },
    // Email/password sign-in — simplest sign-in method for this step.
    // Users register with email + password; no email verification required.
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
    },
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            // First sign-up: create the user's personal company + membership
            // atomically. The org plugin does not do this automatically (see
            // better-auth issue #9070: member row is created after the session
            // on first signup, so we create it here and bind user.orgId in the
            // same hook).
            const orgId = crypto.randomUUID();
            const now = new Date().toISOString();

            const stmts = [
              db.prepare(
                "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)"
              ).bind(orgId, `${user.name ?? user.email}'s Organization`, orgId, now),
              db.prepare(
                "INSERT INTO member (id, userId, organizationId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
              ).bind(crypto.randomUUID(), user.id, orgId, "admin", now),
              db.prepare(
                "INSERT INTO tenants (org_id, tier, database_binding, created_at, updated_at) VALUES (?, 'shared', 'HYPERDRIVE', ?, ?)"
              ).bind(orgId, now, now),
              db.prepare("UPDATE user SET orgId = ? WHERE id = ?").bind(orgId, user.id),
            ];

            if (typeof db.batch === "function") {
              // D1: run all four statements atomically in a single batch.
              await db.batch(stmts);
            } else {
              // better-sqlite3 (schema generation only): run individually.
              for (const stmt of stmts) {
                await stmt.run();
              }
            }
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            // Returning sign-in: bind the user's active organization to the
            // session so `postLogin.consentReferenceId` can read it. On the
            // very first session this may be null (member row created after
            // session); that is a known Better Auth limitation (#9070) and is
            // acceptable because the MCP server gets orgId from the token claim.
            const membership = await db
              .prepare("SELECT organizationId FROM member WHERE userId = ?")
              .bind(session.userId)
              .first<{ organizationId: string }>();

            if (membership) {
              return {
                data: {
                  ...session,
                  activeOrganizationId: membership.organizationId,
                },
              };
            }
            return { data: session };
          },
        },
      },
    },
    plugins: [
      // JWT plugin provides signing keys + JWKS. Required by mcp().
      // `/token` endpoint and `set-auth-jwt` header are disabled so session
      // JWTs cannot be confused with OAuth access tokens (RFC 9068).
      jwt({ disableSettingJwtHeader: true }),
      // `mcp()` is the OAuth 2.1 authorization server for MCP clients. It
      // serves discovery metadata, /oauth2/* endpoints, and binds access tokens
      // to the configured resource. It cannot be combined with oauthProvider().
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        resource: baseURL + "/mcp",
        // DCR enabled as the spec-allowed fallback for clients that don't
        // support CIMD. `allowUnauthenticatedClientRegistration` lets public
        // MCP clients (Claude, ChatGPT) register without a session.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
        scopes: [...MCP_SCOPES],
        // No refresh-token grace period: a rotated refresh token is invalid
        // immediately, so a stolen refresh token cannot be replayed after use.
        refreshTokenReuseInterval: 0,
        // Bind the user's organization into every access token as a namespaced
        // claim. Prefer `referenceId` (company chosen at connect time via
        // postLogin), falling back to `user.orgId` (personal company).
        customAccessTokenClaims: async ({ user, referenceId }) => {
          const userWithOrg = user as { orgId?: string } | null | undefined;
          const orgId = referenceId ?? userWithOrg?.orgId ?? undefined;
          if (!orgId) return {};
          return {
            [ORG_CLAIM]: orgId,
          };
        },
        // Post-login org selection: after signing in, users with multiple
        // companies (or no active company) are sent to /select-organization
        // to pick which company they're acting in. The choice becomes the
        // `referenceId` in the access token claim.
        postLogin: {
          page: "/select-organization",
          shouldRedirect: async ({ session, isContinuation }) => {
            const memberships = await db
              .prepare("SELECT organizationId FROM member WHERE userId = ?")
              .bind(session.userId)
              .all<{ organizationId: string }>();
            const orgIds = memberships.results.map((m) => m.organizationId);
            // Redirect only when the user belongs to multiple organizations.
            // With exactly one, consentReferenceId uses it automatically so
            // the user never sees this page.
            return !isContinuation && orgIds.length > 1;
          },
          // The chosen orgId becomes `referenceId` in the access token claim.
          consentReferenceId: ({ session }) =>
            session.activeOrganizationId as string | undefined,
        },
      }),
      // Organization plugin models companies, members, and roles (tenancy).
      organization(),
      // SSO plugin lets each company register its own OIDC or SAML identity
      // provider, so its staff can sign in with their company accounts. The
      // provider's organizationId is the provisioning target: on a successful
      // OIDC callback, Better Auth creates a member row there with the
      // `member` role (unless the user is already a member or has a pending
      // invitation). Skipping this hook would leave staff signed in with no
      // company membership.
      sso({ organizationProvisioning: { defaultRole: "member" } }),
    ],
  } as Parameters<typeof betterAuth>[0];
}

/**
 * Factory that builds a Better Auth instance per request.
 *
 * `env` is not available at module load in Cloudflare Workers, so Better Auth
 * must be constructed inside the fetch handler where `env` is in scope.
 */
export function createAuth(env: Env, baseURL = env.BETTER_AUTH_URL) {
  return betterAuth(
    createAuthConfig(env.DB, env.BETTER_AUTH_SECRET, baseURL)
  );
}

export type { JWTPayload };
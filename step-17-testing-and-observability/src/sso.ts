import { z } from "zod";
import { escapeHtml } from "./organization";

// ============================================================================
// Linking a company's OIDC provider through Better Auth's SSO plugin
// ============================================================================
// The SSO plugin's /sso/register endpoint needs a signed-in browser session,
// not the connector's OAuth token. An admin links a provider on a signed-in
// page: the organization comes from the session (or an explicit admin choice),
// never from the form, and the plugin itself also checks admin rights for the
// organizationId. On a successful OIDC callback the plugin creates a member row
// in that organization with the configured `member` role.

interface SsoDatabase {
  prepare(sql: string): { bind(...params: unknown[]): SsoStatement };
}
interface SsoStatement {
  all<T>(): Promise<{ results: T[] }> | { results: T[] };
  first<T>(): Promise<T | null> | T | null;
}

export interface AdminOrganization {
  organizationId: string;
  name: string;
  role: string;
}

/**
 * Find the organization an admin may configure SSO for. When the session has
 * an active organization, that one is checked; otherwise the user must have
 * exactly one admin membership so a guessed org ID can never be used.
 */
export async function findAdminOrganization(
  db: SsoDatabase,
  userId: string,
  activeOrganizationId?: string | null
): Promise<AdminOrganization | null> {
  const select = `
    SELECT o.id as organizationId, o.name as name, m.role as role
    FROM member m JOIN organization o ON o.id = m.organizationId`;

  if (activeOrganizationId) {
    const res = await db
      .prepare(`${select} WHERE m.userId = ? AND m.organizationId = ?`)
      .bind(userId, activeOrganizationId)
      .all<{ organizationId: string; name: string; role: string }>();
    const row = res.results?.[0];
    if (!row || row.role !== "admin") return null;
    return {
      organizationId: String(row.organizationId),
      name: String(row.name),
      role: String(row.role),
    };
  }

  const res = await db
    .prepare(`${select} WHERE m.userId = ? AND m.role = 'admin'`)
    .bind(userId)
    .all<{ organizationId: string; name: string; role: string }>();
  const rows = res.results ?? [];
  if (rows.length !== 1) return null;
  const row = rows[0]!;
  return {
    organizationId: String(row.organizationId),
    name: String(row.name),
    role: String(row.role),
  };
}

export const LinkSsoProviderInput = z
  .object({
    providerId: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "Use lowercase letters, digits, '-' or '_'.")
      .describe("Short handle for this provider, for example 'acme-oidc'."),
    issuer: z
      .string()
      .trim()
      .url()
      .refine((value) => value.startsWith("https://"), "The issuer must use HTTPS.")
      .describe("HTTPS issuer URL published by the identity provider."),
    domain: z
      .string()
      .trim()
      .min(3)
      .max(500)
      .regex(
        /^[a-zA-Z0-9.-]+(,[a-zA-Z0-9.-]+)*$/,
        "Use one or more comma-separated email domains, such as acme.com."
      )
      .transform((value) => value.toLowerCase())
      .describe("Email domain(s) whose staff sign in through this provider."),
    clientId: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .describe("Client ID registered with the identity provider."),
    clientSecret: z
      .string()
      .min(1)
      .max(1000)
      .describe("Client secret registered with the identity provider."),
    scopes: z
      .string()
      .trim()
      .max(500)
      .optional()
      .describe("Optional comma-separated OIDC scopes; defaults to the plugin's scopes."),
  })
  .strict();

export type LinkSsoProviderArgs = z.infer<typeof LinkSsoProviderInput>;

export interface LinkSsoProviderResult {
  providerId: string;
  redirectUri: string;
}

interface SsoAuthApi {
  registerSSOProvider: (input: {
    body: {
      providerId: string;
      issuer: string;
      domain: string;
      organizationId: string;
      oidcConfig: {
        clientId: string;
        clientSecret: string;
        pkce: boolean;
        scopes?: string[];
      };
    };
    headers: Headers;
  }) => Promise<unknown>;
}

export interface SsoAuth {
  api: SsoAuthApi;
}

/**
 * Call the plugin's registration endpoint with the signed-in admin's headers.
 * The organizationId is supplied by the page, never by the form body.
 */
export async function linkSsoProvider(
  auth: SsoAuth,
  headers: Headers,
  organizationId: string,
  input: LinkSsoProviderArgs,
  baseURL: string
): Promise<LinkSsoProviderResult> {
  const scopes = input.scopes
    ? input.scopes
        .split(",")
        .map((scope) => scope.trim())
        .filter(Boolean)
    : undefined;

  await auth.api.registerSSOProvider({
    body: {
      providerId: input.providerId,
      issuer: input.issuer,
      domain: input.domain,
      organizationId,
      oidcConfig: {
        clientId: input.clientId,
        clientSecret: input.clientSecret,
        pkce: true,
        ...(scopes && scopes.length > 0 ? { scopes } : {}),
      },
    },
    headers,
  });

  const base = baseURL.replace(/\/+$/, "");
  return {
    providerId: input.providerId,
    redirectUri: `${base}/api/auth/sso/callback/${encodeURIComponent(input.providerId)}`,
  };
}

// ---------------------------------------------------------------------------
// Signed-in pages
// ---------------------------------------------------------------------------

interface MessagePageOptions {
  title: string;
  heading: string;
  message: string;
  linkHref?: string;
  linkLabel?: string;
}

const STYLES = `
    :root {
      --paper: #fafaf9; --surface: #fff; --ink: #0f172a; --muted: #64748b;
      --brand: #1e3a8a; --brand-hover: #1e40af; --accent: #d97706;
      --border: #e2e8f0; --error: #b91c1c; --radius: 0.5rem;
      --shadow: 0 1px 2px 0 rgb(0 0 0 / 0.05);
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      min-height: 100%; background: var(--paper); color: var(--ink);
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
      line-height: 1.5;
    }
    body { display: flex; align-items: center; justify-content: center; padding: 1.5rem; }
    main {
      width: 100%; max-width: 32rem; background: var(--surface);
      border: 1px solid var(--border); border-radius: var(--radius);
      box-shadow: var(--shadow); padding: 1.75rem;
    }
    .brand { font-size: 0.75rem; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: var(--accent); margin-bottom: 0.5rem; }
    h1 { font-size: 1.375rem; font-weight: 700; margin-bottom: 0.75rem; }
    p { color: var(--muted); margin-bottom: 1rem; }
    label { display: block; font-size: 0.75rem; font-weight: 600; color: var(--muted); margin: 0.75rem 0 0.25rem; }
    input {
      width: 100%; padding: 0.625rem 0.75rem; font: inherit; color: var(--ink);
      background: #fff; border: 1px solid var(--border); border-radius: var(--radius);
    }
    code { display: block; overflow-wrap: anywhere; background: var(--paper); border: 1px solid var(--border); border-radius: var(--radius); padding: 0.5rem; margin: 0.5rem 0 1rem; }
    .error { color: var(--error); }
    button, .link-button {
      display: inline-block; width: 100%; text-align: center; background: var(--brand);
      color: #fff; border: 0; border-radius: var(--radius); padding: 0.75rem 1rem;
      font: inherit; font-weight: 600; cursor: pointer; text-decoration: none; margin-top: 1rem;
    }
    button:hover, .link-button:hover { background: var(--brand-hover); }
`;

function renderPage(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)} · Stockroom MCP</title>
  <style>${STYLES}  </style>
</head>
<body>
  <main>
    <div class="brand">Stockroom</div>
    ${body}
  </main>
</body>
</html>`;
}

export function renderLinkSsoForm(options: {
  organizationName: string;
  organizationId: string;
  signedInEmail: string;
}): string {
  return renderPage(
    "Link company SSO",
    `<h1>Link company SSO</h1>
    <p>Link an OIDC identity provider to <strong>${escapeHtml(options.organizationName)}</strong>
    (${escapeHtml(options.organizationId)}). Signed in as ${escapeHtml(options.signedInEmail)}.</p>
    <p>Staff who sign in through this provider become members of this company with the
    <strong>member</strong> role. The server sends no email.</p>
    <form method="POST" action="/link-sso-provider">
      <label for="providerId">Provider ID</label>
      <input id="providerId" name="providerId" required maxlength="64" placeholder="acme-oidc">
      <label for="issuer">Issuer URL</label>
      <input id="issuer" name="issuer" type="url" required placeholder="https://idp.acme.com">
      <label for="domain">Email domain(s)</label>
      <input id="domain" name="domain" required placeholder="acme.com,subsidiary.com">
      <label for="clientId">Client ID</label>
      <input id="clientId" name="clientId" required maxlength="500">
      <label for="clientSecret">Client secret</label>
      <input id="clientSecret" name="clientSecret" type="password" required maxlength="1000">
      <label for="scopes">Scopes (optional, comma-separated)</label>
      <input id="scopes" name="scopes" maxlength="500" placeholder="openid,email,profile">
      <button type="submit">Link provider</button>
    </form>`
  );
}

export function renderLinkSsoMessagePage(options: MessagePageOptions): string {
  const isError = !options.linkHref;
  const link = options.linkHref
    ? `<a class="link-button" href="${escapeHtml(options.linkHref)}">${escapeHtml(options.linkLabel ?? "Continue")}</a>`
    : "";
  return renderPage(
    options.title,
    `<h1>${escapeHtml(options.heading)}</h1>
    <p${isError ? ' class="error"' : ""}>${escapeHtml(options.message)}</p>
    ${link}`
  );
}

export function renderLinkSsoSuccessPage(options: {
  providerId: string;
  redirectUri: string;
  domain: string;
}): string {
  return renderPage(
    "SSO provider linked",
    `<h1>SSO provider linked</h1>
    <p>Provider <strong>${escapeHtml(options.providerId)}</strong> now signs in staff from
    ${escapeHtml(options.domain)} into this company as members.</p>
    <p>Configure this redirect URI at the identity provider:</p>
    <code>${escapeHtml(options.redirectUri)}</code>
    <p>Staff can choose "Sign in with company SSO" on the sign-in page and enter their
    work email. They keep their own company too, so they may be asked which company to act in.</p>
    <a class="link-button" href="/">Done</a>`
  );
}

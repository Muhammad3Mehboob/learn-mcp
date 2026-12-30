// OAuth scope taxonomy for the Stockroom MCP server.
//
// Three scopes cover the server's surface:
// - mcp.read: read-only tools, resources and extension reads
// - mcp.write: tools that create or change data
// - mcp.admin: tools that manage company settings, members and admin operations
//
// The same list is advertised in the protected resource metadata and the
// authorization server metadata, and the DCR endpoint rejects unknown scopes.

import {
  OAuthError,
  OAuthErrorCode,
  bearerAuthChallengeResponse,
} from "@modelcontextprotocol/server";
import type { AuthInfo } from "@modelcontextprotocol/server";
import type { JWTPayload } from "./auth";
import type { TenantContext } from "./tenant";

export const SCOPE_READ = "mcp.read";
export const SCOPE_WRITE = "mcp.write";
export const SCOPE_ADMIN = "mcp.admin";
export const MCP_SCOPES = [SCOPE_READ, SCOPE_WRITE, SCOPE_ADMIN] as const;

// Tools and the scopes each requires.
export const TOOL_SCOPES: Record<string, readonly string[]> = {
  // Read-only tools.
  describe_schema: [SCOPE_READ],
  search_sales_policy: [SCOPE_READ],
  find_products: [SCOPE_READ],
  answer_business_question: [SCOPE_READ],
  list_orders: [SCOPE_READ],
  get_sales_summary: [SCOPE_READ],
  open_order_form: [SCOPE_READ],
  get_import_status: [SCOPE_READ],
  get_report_status: [SCOPE_READ],
  view_draft: [SCOPE_READ],
  list_recent_events: [SCOPE_READ],
  compare_designs: [SCOPE_READ],
  list_my_companies: [SCOPE_READ],
  get_company_settings: [SCOPE_READ],
  get_company_playbook: [SCOPE_READ],
  // Write tools.
  create_order: [SCOPE_WRITE],
  start_sales_report: [SCOPE_WRITE],
  generate_sales_report: [SCOPE_WRITE],
  add_to_draft: [SCOPE_WRITE],
  clear_draft: [SCOPE_WRITE],
  submit_draft: [SCOPE_WRITE],
  // Admin tools.
  add_policy_document: [SCOPE_ADMIN],
  bulk_import_orders: [SCOPE_ADMIN],
  approve_report: [SCOPE_ADMIN],
  subscribe_company_event: [SCOPE_ADMIN],
  list_company_members: [SCOPE_ADMIN],
  update_company_settings: [SCOPE_ADMIN],
  update_company_playbook: [SCOPE_ADMIN],
  invite_member: [SCOPE_ADMIN],
  remove_member: [SCOPE_ADMIN],
};

// Raw extension methods (tasks/*, events/*, skills/*) are not covered by the
// SDK's scope-challenge resolver, so they get an explicit check.
export const RAW_METHOD_SCOPES: Record<string, readonly string[]> = {
  "tasks/get": [SCOPE_READ],
  "tasks/update": [SCOPE_WRITE],
  "tasks/cancel": [SCOPE_WRITE],
  "events/list": [SCOPE_READ],
  "events/subscribe": [SCOPE_ADMIN],
  "events/poll": [SCOPE_READ],
  "events/unsubscribe": [SCOPE_ADMIN],
  "skills/list": [SCOPE_READ],
  "skills/get": [SCOPE_READ],
};

// Skills are served as resources (skill:// URIs) through the SkillsExtension
// (its resource template does not take a scopeChallenge), so a
// resources/read of a skill URI needs the read scope. Widget ui:// resources
// have their own scopeChallenge via registerAppResource, but this check also
// covers the direct-call path where no authInfo reaches the SDK.
export function requiredScopesForRawMethod(
  method: string,
  params?: unknown
): readonly string[] | null {
  if (RAW_METHOD_SCOPES[method] !== undefined) {
    return RAW_METHOD_SCOPES[method];
  }
  if (method === "resources/read") {
    const uri = (params as { uri?: unknown } | undefined)?.uri;
    if (typeof uri === "string" && (uri.startsWith("skill://") || uri.startsWith("ui://"))) {
      return [SCOPE_READ];
    }
  }
  return null;
}

export function requiredScopesForTool(name: string): readonly string[] | undefined {
  return TOOL_SCOPES[name];
}

// The access token's scope claim is a space-delimited string (Better Auth) or
// an array (defensive).
export function tokenScopesFromClaims(claims: JWTPayload): string[] {
  const scope = (claims as { scope?: unknown }).scope;
  if (typeof scope === "string") {
    return scope.split(/\s+/).filter(Boolean);
  }
  if (Array.isArray(scope)) {
    return scope.filter((s): s is string => typeof s === "string");
  }
  return [];
}

// Build the SDK AuthInfo from a verified access token and its claims.
// The token is used only for scope/challenge decisions on this server; it is
// never forwarded to another service.
export function buildAuthInfo(
  request: Request,
  claims: JWTPayload,
  baseURL: string,
  tenant?: TenantContext
): AuthInfo {
  const authorization = request.headers.get("authorization");
  const match = /^Bearer (.+)$/.exec(authorization ?? "");
  const token = match ? match[1]! : "";
  const azp = (claims as { azp?: unknown }).azp;
  const client_id = (claims as { client_id?: unknown }).client_id;
  const clientId = typeof azp === "string" ? azp : typeof client_id === "string" ? client_id : "unknown";
  const resourceUrl = `${baseURL}/mcp`;
  const authInfo: AuthInfo = {
    token,
    clientId,
    scopes: tokenScopesFromClaims(claims),
  };
  const exp = (claims as { exp?: unknown }).exp;
  if (typeof exp === "number") {
    authInfo.expiresAt = exp;
  }
  authInfo.resource = new URL(resourceUrl);
  authInfo.resourceMetadataUrl = `${baseURL}/.well-known/oauth-protected-resource/mcp`;
  // Carry the D1-verified tenant on AuthInfo.extra so the confirmation codec's
  // bind callback reads the CURRENT request's company/user/role, not the
  // tenant from the request that minted the state.
  if (tenant) {
    authInfo.extra = {
      orgId: tenant.orgId,
      userId: tenant.userId,
      role: tenant.role,
      tier: tenant.tier,
      databaseBinding: tenant.databaseBinding,
    };
  }
  return authInfo;
}

// Check the JSON-RPC requests in the body for raw extension methods and skill
// resource reads, and return the RFC 6750 insufficient_scope challenge when
// the token lacks a required scope.
export async function enforceRawMethodScopes(
  request: Request,
  tokenScopes: ReadonlySet<string>,
  resourceMetadataUrl: string
): Promise<Response | null> {
  if (request.method !== "POST") return null;
  if (!request.headers.get("content-type")?.includes("application/json")) return null;
  let parsed: unknown;
  try {
    const clone = request.clone();
    const text = await clone.text();
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const messages: unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed !== null && typeof parsed === "object" && "method" in parsed
      ? [parsed]
      : [];
  for (const message of messages) {
    if (typeof message !== "object" || message === null) continue;
    const m = message as { method?: unknown; params?: unknown };
    if (typeof m.method !== "string") continue;
    const required = requiredScopesForRawMethod(m.method, m.params);
    if (required === null) continue;
    const missing = required.filter((scope) => !tokenScopes.has(scope));
    if (missing.length > 0) {
      const error = new OAuthError(
        OAuthErrorCode.InsufficientScope,
        "Insufficient scope"
      );
      return bearerAuthChallengeResponse(error, {
        requiredScopes: [...required],
        resourceMetadataUrl,
      });
    }
  }
  return null;
}

// Build the 401 challenge response for an invalid access token (missing or
// expired exp claim). requireMcpAuth/jose already rejects expired tokens;
// this covers a token that reached the handler without a usable exp claim.
export function invalidTokenChallenge(
  message: string,
  resourceMetadataUrl: string
): Response {
  const error = new OAuthError(OAuthErrorCode.InvalidToken, message);
  return bearerAuthChallengeResponse(error, {
    requiredScopes: [],
    resourceMetadataUrl,
  });
}

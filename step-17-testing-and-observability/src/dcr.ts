import { z } from "zod";
import { MCP_SCOPES, SCOPE_READ } from "./scopes";

// ============================================================================
// Dynamic Client Registration (RFC 7591) metadata validation
// ============================================================================
// The Worker's custom registration endpoint writes directly into Better Auth's
// oauthClient table, so it must enforce the same kind of rules the library's
// own route does: public clients only (PKCE), strict redirect URIs, known
// scopes, supported grant/response types, and a size cap. Keeping this pure
// makes the rules unit-testable without D1.

export const MAX_DCR_BODY_BYTES = 16 * 1024;
export const MAX_DCR_REDIRECT_URIS = 10;
export const MAX_DCR_REDIRECT_URI_LENGTH = 2048;

const ALLOWED_GRANT_TYPES = ["authorization_code", "refresh_token"] as const;
const ALLOWED_RESPONSE_TYPES = ["code"] as const;
const ALLOWED_SCOPES = new Set<string>(MCP_SCOPES);

const RedirectUriSchema = z
  .string()
  .min(1)
  .max(MAX_DCR_REDIRECT_URI_LENGTH)
  .superRefine((value, ctx) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      ctx.addIssue({ code: "custom", message: "redirect_uris must contain valid URLs" });
      return;
    }
    if (url.hash) {
      ctx.addIssue({ code: "custom", message: "redirect URIs must not include a fragment" });
    }
    if (url.username || url.password) {
      ctx.addIssue({ code: "custom", message: "redirect URIs must not include userinfo" });
    }
    if (url.protocol === "https:") return;
    if (url.protocol === "http:" && isLoopbackHostname(url.hostname)) return;
    ctx.addIssue({
      code: "custom",
      message:
        "redirect URIs must use https (http is allowed only for localhost, 127.0.0.1 or [::1])",
    });
  });

const ClientRegistrationBodySchema = z.object({
  redirect_uris: z
    .array(RedirectUriSchema)
    .min(1)
    .max(MAX_DCR_REDIRECT_URIS),
  client_name: z.string().trim().min(1).max(200).optional(),
  scope: z
    .union([z.string().max(1000), z.array(z.string().max(100)).max(20)])
    .optional(),
  grant_types: z.array(z.string().max(100)).max(10).optional(),
  response_types: z.array(z.string().max(100)).max(10).optional(),
  token_endpoint_auth_method: z.string().max(100).optional(),
  application_type: z.string().max(100).optional(),
  software_id: z.string().max(200).optional(),
  software_version: z.string().max(100).optional(),
  contacts: z.array(z.string().max(320)).max(10).optional(),
  tos_uri: z.string().url().max(2048).optional(),
  policy_uri: z.string().url().max(2048).optional(),
});

export interface ClientRegistrationMetadata {
  redirectUris: string[];
  clientName: string | null;
  scopes: string[];
  grantTypes: string[];
  responseTypes: string[];
  tokenEndpointAuthMethod: "none";
  applicationType: "web" | "native";
  softwareId: string | null;
  softwareVersion: string | null;
  contacts: string[];
  tosUri: string | null;
  policyUri: string | null;
}

export type ClientRegistrationParseResult =
  | { ok: true; data: ClientRegistrationMetadata }
  | { ok: false; status: 400 | 413; error: string; error_description: string };

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

function fail(
  status: 400 | 413,
  error: string,
  error_description: string
): ClientRegistrationParseResult {
  return { ok: false, status, error, error_description };
}

/**
 * Parse and validate a DCR request body. Unknown metadata fields are ignored
 * (RFC 7591 lets servers ignore metadata they do not understand), but every
 * field this endpoint stores is validated.
 */
export function parseClientRegistrationBody(rawBody: string): ClientRegistrationParseResult {
  if (new TextEncoder().encode(rawBody).length > MAX_DCR_BODY_BYTES) {
    return fail(413, "invalid_client_metadata", "Registration request body is too large.");
  }
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawBody);
  } catch {
    return fail(400, "invalid_client_metadata", "Registration request body must be valid JSON.");
  }
  if (
    parsedBody === null ||
    typeof parsedBody !== "object" ||
    Array.isArray(parsedBody)
  ) {
    return fail(400, "invalid_client_metadata", "Registration request body must be a JSON object.");
  }

  const parsed = ClientRegistrationBodySchema.safeParse(parsedBody);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path.length ? issue.path.join(".") + ": " : "";
    return fail(
      400,
      "invalid_client_metadata",
      `Invalid client metadata: ${field}${issue?.message ?? "invalid value"}`
    );
  }
  const body = parsed.data;

  // Public MCP clients only. Confidential clients would need hashed secret
  // storage and client authentication at the token endpoint, which this route
  // does not implement.
  const authMethod = body.token_endpoint_auth_method ?? "none";
  if (authMethod !== "none") {
    return fail(
      400,
      "invalid_client_metadata",
      'Only public clients (token_endpoint_auth_method "none") are supported.'
    );
  }

  const applicationType = body.application_type ?? "web";
  if (applicationType !== "web" && applicationType !== "native") {
    return fail(
      400,
      "invalid_client_metadata",
      'application_type must be "web" or "native".'
    );
  }

  let requestedScopes: string[];
  if (typeof body.scope === "string") {
    requestedScopes = body.scope.split(/\s+/).filter(Boolean);
  } else if (Array.isArray(body.scope)) {
    requestedScopes = body.scope.filter(Boolean);
  } else {
    requestedScopes = [SCOPE_READ];
  }
  if (requestedScopes.length === 0) requestedScopes = [SCOPE_READ];
  requestedScopes = [...new Set(requestedScopes)];
  const invalidScopes = requestedScopes.filter((s) => !ALLOWED_SCOPES.has(s));
  if (invalidScopes.length > 0) {
    return fail(400, "invalid_scope", "Unsupported scope: " + invalidScopes.join(", "));
  }

  const grantTypes = body.grant_types ? [...new Set(body.grant_types)] : [...ALLOWED_GRANT_TYPES];
  if (
    grantTypes.length === 0 ||
    !grantTypes.includes("authorization_code") ||
    grantTypes.some(
      (g) => !(ALLOWED_GRANT_TYPES as readonly string[]).includes(g)
    )
  ) {
    return fail(
      400,
      "invalid_client_metadata",
      'grant_types must include "authorization_code" and may contain only "authorization_code" and "refresh_token".'
    );
  }

  const responseTypes = body.response_types ? [...new Set(body.response_types)] : [...ALLOWED_RESPONSE_TYPES];
  if (
    responseTypes.length !== 1 ||
    responseTypes[0] !== "code"
  ) {
    return fail(
      400,
      "invalid_client_metadata",
      'response_types must be ["code"].'
    );
  }

  return {
    ok: true,
    data: {
      redirectUris: [...new Set(body.redirect_uris)],
      clientName: body.client_name ?? null,
      scopes: requestedScopes,
      grantTypes,
      responseTypes,
      tokenEndpointAuthMethod: "none",
      applicationType,
      softwareId: body.software_id ?? null,
      softwareVersion: body.software_version ?? null,
      contacts: body.contacts ? [...new Set(body.contacts)] : [],
      tosUri: body.tos_uri ?? null,
      policyUri: body.policy_uri ?? null,
    },
  };
}

/**
 * Whether a requested redirect_uri is one the client registered. Loopback
 * clients may use any port on the loopback host (RFC 8252 section 7.3).
 */
export function isRegisteredRedirectUri(
  requested: string,
  registered: string[]
): boolean {
  if (registered.includes(requested)) return true;
  let requestedUrl: URL;
  try {
    requestedUrl = new URL(requested);
  } catch {
    return false;
  }
  if (requestedUrl.protocol !== "http:" || !isLoopbackHostname(requestedUrl.hostname)) {
    return false;
  }
  return registered.some((candidate) => {
    try {
      const candidateUrl = new URL(candidate);
      return (
        candidateUrl.protocol === "http:" &&
        isLoopbackHostname(candidateUrl.hostname) &&
        candidateUrl.hostname === requestedUrl.hostname &&
        candidateUrl.pathname === requestedUrl.pathname &&
        candidateUrl.search === requestedUrl.search &&
        candidateUrl.hash === requestedUrl.hash
      );
    } catch {
      return false;
    }
  });
}

// Confirmations for destructive and irreversible tools (MCP 2026-07-28
// Elicitation + Multi Round-Trip Requests).
//
// The requestState codec (createRequestStateCodec) supplies HMAC-SHA256
// sealing, a short expiry and constant-time MAC/bind checks. It does NOT know
// who the caller is or what tool is being called: `bind(ctx)` is whatever we
// pass it, and it is called on both mint and verify. So our bind string carries
// the company, user, live D1 role/tier, OAuth client ID, protocol method and
// the client's elicitation mode, while the sealed payload carries the tool
// name and a digest of the canonical tool arguments (checked on every retry).

import {
  CLIENT_CAPABILITIES_META_KEY,
  acceptedContent,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type CallToolResult,
  type InputRequiredResult,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "./tenant";
import { toolRejection } from "./safety";

// Worker secret. Set with `cf workers secrets update CONFIRMATION_HMAC_KEY`
// (at least 32 bytes, e.g. `openssl rand -hex 32`) and in git-ignored
// `.dev.vars` for local dev. Never committed.
export const CONFIRMATION_HMAC_SECRET = "CONFIRMATION_HMAC_KEY";
export const CONFIRMATION_TTL_SECONDS = 120;
export const CONFIRMATION_INPUT_KEY = "confirm";
export const CONFIRMATION_TOKEN_FIELD = "confirmation_token";
export const CONFIRMATION_PHRASE_FIELD = "confirmation_phrase";

// Form-mode elicitation asks for a typed confirmation phrase only. Never
// passwords, tokens, API keys or payment details (Elicitation spec, Form Mode
// Security).
// Not `.strict()`: Zod's `additionalProperties: false` is not part of the
// elicitation form schema subset, and the SDK rejects unsupported constraints.
export const ConfirmPhraseSchema = z.object({
  phrase: z.string().min(1).max(200),
});

export type ConfirmMode = "form" | "fallback";

export interface ConfirmPayload {
  v: 1;
  flow: "confirm";
  mode: ConfirmMode;
  tool: string;
  argsDigest: string;
  expectedPhrase: string;
  summary: string;
}

export interface DestructiveAction {
  summary: string;
  expectedPhrase: string;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function countItems(value: unknown): number | null {
  return Array.isArray(value) ? value.length : null;
}

// Every tool that destroys, replaces, removes or irreversibly publishes data.
// The summary states exactly what will happen; the phrase is either an
// identifier from the arguments (order/document/user/run ID) or a word the
// tool names. Both are shown to the user before anything is executed.
export const DESTRUCTIVE_TOOLS = [
  "add_policy_document",
  "approve_report",
  "bulk_import_orders",
  "clear_draft",
  "remove_member",
  "update_company_playbook",
  "update_company_settings",
] as const;

export function destructiveAction(
  tool: string,
  args: Record<string, unknown>
): DestructiveAction | null {
  switch (tool) {
    case "add_policy_document": {
      const id = str(args.documentId);
      return {
        summary:
          `Replace policy document '${id ?? "(unknown)"}' with the submitted numbered rules. ` +
          "All existing passages for this document will be deleted and re-embedded; this cannot be undone.",
        expectedPhrase: id ?? "REPLACE",
      };
    }
    case "approve_report": {
      const runId = str(args.run_id);
      return {
        summary:
          `Publish sales report '${runId ?? "(unknown)"}' now. ` +
          "The report will be marked published and cannot be unpublished.",
        expectedPhrase: runId ?? "PUBLISH",
      };
    }
    case "bulk_import_orders": {
      const rows = countItems(args.rows) ?? countItems(args.orders);
      return {
        summary:
          `Import ${rows ?? "the submitted"} CSV rows and create pending orders for your company. ` +
          "Rows are written irreversibly; rows whose order ID already exists are skipped.",
        expectedPhrase: "IMPORT",
      };
    }
    case "clear_draft":
      return {
        summary:
          "Delete your current draft order and all of its product lines. " +
          "Submitted orders are not affected, and this cannot be undone.",
        expectedPhrase: "CLEAR",
      };
    case "remove_member": {
      const userId = str(args.target_user_id);
      return {
        summary:
          `Remove user '${userId ?? "(unknown)"}' from your company. ` +
          "They lose access on their next call and must be re-invited to return.",
        expectedPhrase: userId ?? "REMOVE",
      };
    }
    case "update_company_playbook":
      return {
        summary:
          "Replace your company's playbook (monthly sales target, product terms and sign-off steps) " +
          "with the submitted values. The previous values are overwritten.",
        expectedPhrase: "UPDATE",
      };
    case "update_company_settings":
      return {
        summary:
          "Replace your company's settings (currency, fiscal year start month and sales threshold) " +
          "with the submitted values. The previous values are overwritten.",
        expectedPhrase: "UPDATE",
      };
    default:
      return null;
  }
}

// Canonical JSON with sorted object keys, so argument key order cannot change
// the digest on retry.
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(",")}}`;
}

// The two fallback-only fields are stripped before digesting so the first and
// second calls hash the same business arguments.
export function coreArgs(
  args: Record<string, unknown>
): Record<string, unknown> {
  const copy = { ...args };
  delete copy[CONFIRMATION_TOKEN_FIELD];
  delete copy[CONFIRMATION_PHRASE_FIELD];
  return copy;
}

export async function canonicalArgsDigest(args: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(stableStringify(args));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// A client supports form-mode elicitation when `elicitation` is declared in
// the per-request client capabilities. An empty object means form mode per
// the 2026-07-28 spec; `url` alone does not.
export function elicitationMode(ctx: unknown): ConfirmMode {
  const carrier = ctx as
    | { mcpReq?: { envelope?: Record<string, unknown> } }
    | null
    | undefined;
  const capabilities = carrier?.mcpReq?.envelope?.[
    CLIENT_CAPABILITIES_META_KEY
  ] as { elicitation?: { form?: unknown; url?: unknown } } | undefined;
  const elicitation = capabilities?.elicitation;
  if (elicitation === undefined) return "fallback";
  if (typeof elicitation !== "object" || elicitation === null) return "fallback";
  if (elicitation.url !== undefined && elicitation.form === undefined) {
    return "fallback";
  }
  return "form";
}

// EXACTLY what our `bind` callback puts into the codec's domain-separated
// HMAC bind tag (NUL-separated fields):
//
//   "confirm" \0 currentTenant.orgId \0 currentTenant.userId \0
//   currentTenant.role \0 currentTenant.tier \0
//   currentTenant.databaseBinding \0 ctx.mcpReq.method \0
//   (ctx.http?.authInfo?.clientId ?? "") \0 elicitationMode(ctx)
//
// currentTenant is read from ctx.http.authInfo.extra (populated from the
// verified token + live D1 row on every /mcp request) and falls back to the
// gate's tenant for direct in-process calls. So a state minted for one company
// or user is refused when echoed by anyone else, even if the same gate were
// reused. The codec hashes this string under CONFIRMATION_HMAC_KEY with the
// "mcp.requestState.bind:" prefix and compares it in constant time on verify.
// The tool name and canonical arguments digest are in the HMAC-protected
// payload and checked by challenge() against the current call on every retry,
// because `bind(ctx)` only receives the ServerContext, not the tool arguments.
export function bindValues(
  ctx: ServerContext,
  fallbackTenant: TenantContext
): readonly string[] {
  const extra = ctx.http?.authInfo?.extra as Partial<TenantContext> | undefined;
  const tenant: TenantContext =
    typeof extra?.orgId === "string" &&
    typeof extra?.userId === "string" &&
    typeof extra?.role === "string" &&
    typeof extra?.tier === "string" &&
    typeof extra?.databaseBinding === "string"
      ? (extra as TenantContext)
      : fallbackTenant;
  const clientId = ctx.http?.authInfo?.clientId ?? "";
  return [
    "confirm",
    tenant.orgId,
    tenant.userId,
    tenant.role,
    tenant.tier,
    tenant.databaseBinding,
    ctx.mcpReq.method,
    clientId,
    elicitationMode(ctx),
  ];
}

export function bindString(ctx: ServerContext, tenant: TenantContext): string {
  return bindValues(ctx, tenant).join("\0");
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  if (left.byteLength !== right.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) {
    diff |= left[i]! ^ right[i]!;
  }
  return diff === 0;
}

export interface ConfirmationGate {
  readonly codec: RequestStateCodec<ConfirmPayload>;
  // Passed directly to McpServerOptions.requestState.verify so the SDK seam
  // refuses missing/changed/expired/other-user state before dispatch.
  verifyEchoedState(
    state: string,
    ctx: ServerContext
  ): Promise<ConfirmPayload>;
  // Returns null when confirmation is satisfied (execute the tool), or a
  // result to return immediately (challenge, fallback summary or refusal).
  challenge(input: {
    tool: string;
    args: Record<string, unknown>;
    ctx: ServerContext;
    summary: string;
    expectedPhrase: string;
    confirmationToken?: string;
    confirmationPhrase?: string;
  }): Promise<CallToolResult | InputRequiredResult | null>;
}

export function createConfirmationGate(options: {
  key: string;
  tenant: TenantContext;
  ttlSeconds?: number;
}): ConfirmationGate {
  const { tenant } = options;
  // createRequestStateCodec rejects keys shorter than 32 bytes.
  const codec = createRequestStateCodec<ConfirmPayload>({
    key: options.key,
    ttlSeconds: options.ttlSeconds ?? CONFIRMATION_TTL_SECONDS,
    bind: (ctx) => bindString(ctx, tenant),
  });

  async function verifyFor(
    state: string,
    ctx: ServerContext,
    tool: string,
    args: Record<string, unknown>,
    mode: ConfirmMode
  ): Promise<ConfirmPayload | null> {
    let payload: ConfirmPayload;
    try {
      payload = await codec.verify(state, ctx);
    } catch {
      return null;
    }
    if (
      payload === null ||
      typeof payload !== "object" ||
      payload.v !== 1 ||
      payload.flow !== "confirm" ||
      payload.mode !== mode ||
      payload.tool !== tool ||
      typeof payload.expectedPhrase !== "string" ||
      typeof payload.argsDigest !== "string"
    ) {
      return null;
    }
    const digest = await canonicalArgsDigest(args);
    if (!constantTimeEqual(payload.argsDigest, digest)) return null;
    return payload;
  }

  return {
    codec,
    verifyEchoedState: (state, ctx) => codec.verify(state, ctx),
    async challenge({
      tool,
      args: rawArgs,
      ctx,
      summary,
      expectedPhrase,
      confirmationToken = rawArgs[CONFIRMATION_TOKEN_FIELD] as
        | string
        | undefined,
      confirmationPhrase = rawArgs[CONFIRMATION_PHRASE_FIELD] as
        | string
        | undefined,
    }) {
      const args = coreArgs(rawArgs);
      const mode = elicitationMode(ctx);
      const refusal = (message: string) =>
        toolRejection(tenant.orgId, tool, message);

      if (mode === "form") {
        const verifiedState = ctx.mcpReq.requestState?.() as
          | ConfirmPayload
          | undefined;
        const responses = ctx.mcpReq.inputResponses;
        const hasResponse = inputResponse(responses, CONFIRMATION_INPUT_KEY).kind !== "missing";

        // A retry with an elicitation answer but no requestState (or one that
        // failed the codec's MAC/expiry/bind check at the seam) is refused.
        if (hasResponse && verifiedState === undefined) {
          return refusal(
            "Confirmation refused: missing, changed or expired requestState. Start the call again."
          );
        }
        if (verifiedState === undefined) {
          const argsDigest = await canonicalArgsDigest(args);
          const payload: ConfirmPayload = {
            v: 1,
            flow: "confirm",
            mode,
            tool,
            argsDigest,
            expectedPhrase,
            summary,
          };
          const requestState = await codec.mint(payload, ctx);
          return inputRequired({
            inputRequests: {
              [CONFIRMATION_INPUT_KEY]: inputRequired.elicit({
                message:
                  `${summary}\n\n` +
                  `Type "${expectedPhrase}" to confirm. Nothing has been changed yet.`,
                requestedSchema: ConfirmPhraseSchema,
              }),
            },
            requestState,
          });
        }

        // The SDK's requestState.verify hook already checked the HMAC, expiry
        // and bind tag; now check tool, arguments and the typed phrase.
        if (
          verifiedState.mode !== mode ||
          verifiedState.tool !== tool ||
          !constantTimeEqual(
            verifiedState.argsDigest,
            await canonicalArgsDigest(args)
          )
        ) {
          return refusal(
            "Confirmation refused: the requestState does not match this call. Start again."
          );
        }
        const content = acceptedContent(
          responses,
          CONFIRMATION_INPUT_KEY,
          ConfirmPhraseSchema
        );
        if (content === undefined) {
          return refusal(
            "Confirmation declined or cancelled. Nothing was changed."
          );
        }
        if (!constantTimeEqual(content.phrase, verifiedState.expectedPhrase)) {
          return refusal(
            `Confirmation refused: type "${verifiedState.expectedPhrase}" exactly. Nothing was changed.`
          );
        }
        return null;
      }

      // Two-call fallback for clients that do not declare form elicitation.
      // `isError: true` marks "action required, nothing changed" so the SDK's
      // output-schema validation for tools/call does not reject our summary
      // payload; structuredContent still carries the sealed token.
      if (confirmationToken === undefined) {
        const argsDigest = await canonicalArgsDigest(args);
        const payload: ConfirmPayload = {
          v: 1,
          flow: "confirm",
          mode,
          tool,
          argsDigest,
          expectedPhrase,
          summary,
        };
        const token = await codec.mint(payload, ctx);
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                `${summary}\n\n` +
                `To confirm, call ${tool} again with ` +
                `${CONFIRMATION_TOKEN_FIELD} set to the token below and ` +
                `${CONFIRMATION_PHRASE_FIELD} set to "${expectedPhrase}". ` +
                "Nothing has been changed yet.",
            },
          ],
          structuredContent: {
            status: "confirmation_required",
            summary,
            expected_phrase: expectedPhrase,
            [CONFIRMATION_TOKEN_FIELD]: token,
            cacheScope: "private",
          },
        };
      }

      if (
        typeof confirmationToken !== "string" ||
        typeof confirmationPhrase !== "string"
      ) {
        return refusal(
          "Confirmation refused: token or phrase missing. Start the call again."
        );
      }
      const payload = await verifyFor(
        confirmationToken,
        ctx,
        tool,
        args,
        mode
      );
      if (payload === null) {
        return refusal(
          "Confirmation refused: missing, changed, expired or foreign confirmation token. Start the call again."
        );
      }
      if (!constantTimeEqual(confirmationPhrase, payload.expectedPhrase)) {
        return refusal(
          `Confirmation refused: type "${payload.expectedPhrase}" exactly. Nothing was changed.`
        );
      }
      return null;
    },
  };
}

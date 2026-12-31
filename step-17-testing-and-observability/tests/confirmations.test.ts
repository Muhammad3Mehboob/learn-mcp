import { describe, it, expect } from "vitest";
import {
  CLIENT_CAPABILITIES_META_KEY,
  type ServerContext,
} from "@modelcontextprotocol/server";
import {
  CONFIRMATION_HMAC_SECRET,
  CONFIRMATION_INPUT_KEY,
  CONFIRMATION_PHRASE_FIELD,
  CONFIRMATION_TOKEN_FIELD,
  DESTRUCTIVE_TOOLS,
  bindString,
  bindValues,
  canonicalArgsDigest,
  createConfirmationGate,
  destructiveAction,
  elicitationMode,
} from "../src/confirmations";
import { buildMcpHandler } from "../src/index";
import type { TenantContext } from "../src/tenant";
import { createMemoryUserState } from "./helpers/memory-user-state";

// Test-only 64-byte key. Real deployments read CONFIRMATION_HMAC_KEY from a
// Worker secret; this value is never used outside tests.
const KEY = "0123456789abcdef".repeat(4);
const ORIGIN = "http://localhost";

const TENANT_A: TenantContext = {
  orgId: "org-a",
  userId: "user-a",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};
const USER_B_SAME_COMPANY: TenantContext = {
  ...TENANT_A,
  userId: "user-b",
};
const TENANT_B: TenantContext = {
  orgId: "org-b",
  userId: "user-b",
  role: "admin",
  tier: "enterprise",
  databaseBinding: "HYPERDRIVE_ENTERPRISE",
};
const MEMBER_A: TenantContext = {
  ...TENANT_A,
  role: "member",
};

const FORM_CAPS = { elicitation: { form: {} } };
const NO_ELICITATION_CAPS = {};

function fakeContext(
  tenant: TenantContext,
  options: {
    caps?: Record<string, unknown>;
    clientId?: string;
    state?: unknown;
    inputResponses?: Record<string, unknown>;
    method?: string;
  } = {}
): ServerContext {
  const state = options.state;
  return {
    mcpReq: {
      method: options.method ?? "tools/call",
      envelope: {
        [CLIENT_CAPABILITIES_META_KEY]: options.caps ?? FORM_CAPS,
      },
      inputResponses: options.inputResponses,
      requestState: () => state,
      log: async () => {},
      elicitInput: async () => ({ action: "cancel" }),
      requestSampling: async () => {
        throw new Error("not used");
      },
    },
    http: {
      authInfo: {
        token: "test-token",
        clientId: options.clientId ?? "mcp-client-a",
        scopes: ["mcp.read", "mcp.write", "mcp.admin"],
        extra: {
          orgId: tenant.orgId,
          userId: tenant.userId,
          role: tenant.role,
          tier: tenant.tier,
          databaseBinding: tenant.databaseBinding,
        },
      },
    },
  } as unknown as ServerContext;
}

function gateFor(tenant: TenantContext, ttlSeconds?: number) {
  return createConfirmationGate({ key: KEY, tenant, ttlSeconds });
}

function elicitResponse(phrase: string) {
  return {
    [CONFIRMATION_INPUT_KEY]: {
      action: "accept",
      content: { phrase },
    },
  };
}

async function sendTool(
  tenant: TenantContext,
  gate: ReturnType<typeof gateFor>,
  tool: string,
  args: Record<string, unknown>,
  options: {
    caps?: Record<string, unknown>;
    requestState?: string;
    inputResponses?: Record<string, unknown>;
  } = {}
): Promise<any> {
  const memory = createMemoryUserState();
  const handler = buildMcpHandler(
    tenant,
    {} as never,
    {} as never,
    { userState: memory.userState, confirmation: gate }
  );
  const params: Record<string, unknown> = {
    name: tool,
    arguments: args,
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
      "io.modelcontextprotocol/clientCapabilities": options.caps ?? FORM_CAPS,
    },
  };
  if (options.requestState !== undefined) {
    params.requestState = options.requestState;
  }
  if (options.inputResponses !== undefined) {
    params.inputResponses = options.inputResponses;
  }
  const res = await handler.fetch(
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Host: "localhost",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": tool,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
    }),
    {
      authInfo: {
        token: "test-token",
        clientId: "mcp-client-a",
        scopes: ["mcp.read", "mcp.write", "mcp.admin"],
        extra: {
          orgId: tenant.orgId,
          userId: tenant.userId,
          role: tenant.role,
          tier: tenant.tier,
          databaseBinding: tenant.databaseBinding,
        },
      },
    }
  );
  const text = await res.text();
  return {
    status: res.status,
    body: text.startsWith("event:") ? JSON.parse(text.split("data: ")[1]!.split("\n")[0]!) : JSON.parse(text),
  };
}

describe("destructive tool registry", () => {
  it("covers every destructive or irreversible tool with a clear summary and phrase", () => {
    expect([...DESTRUCTIVE_TOOLS].sort()).toEqual([
      "add_policy_document",
      "approve_report",
      "bulk_import_orders",
      "clear_draft",
      "remove_member",
      "update_company_playbook",
      "update_company_settings",
    ]);
    for (const tool of DESTRUCTIVE_TOOLS) {
      const action = destructiveAction(tool, {});
      expect(action).not.toBeNull();
      expect(action!.summary.length).toBeGreaterThan(30);
      expect(action!.expectedPhrase.length).toBeGreaterThan(0);
    }
    expect(destructiveAction("describe_schema", {})).toBeNull();
  });

  it("uses the target identifier as the phrase when a tool names one", () => {
    expect(
      destructiveAction("remove_member", { target_user_id: "user-42" })
        ?.expectedPhrase
    ).toBe("user-42");
    expect(
      destructiveAction("add_policy_document", { documentId: "returns" })
        ?.expectedPhrase
    ).toBe("returns");
    expect(
      destructiveAction("approve_report", { run_id: "run-99" })?.expectedPhrase
    ).toBe("run-99");
  });

  it("names the secret in the environment contract", () => {
    expect(CONFIRMATION_HMAC_SECRET).toBe("CONFIRMATION_HMAC_KEY");
  });
});

describe("bind function and elicitation mode", () => {
  it("binds company, user, live role, tier, database, method, client and mode", () => {
    const ctx = fakeContext(TENANT_A);
    expect(bindValues(ctx, TENANT_A)).toEqual([
      "confirm",
      "org-a",
      "user-a",
      "admin",
      "shared",
      "HYPERDRIVE",
      "tools/call",
      "mcp-client-a",
      "form",
    ]);
    expect(bindString(ctx, TENANT_A)).toBe(bindValues(ctx, TENANT_A).join("\0"));
  });

  it("detects form support from the per-request client capabilities", () => {
    expect(elicitationMode(fakeContext(TENANT_A, { caps: FORM_CAPS }))).toBe("form");
    expect(elicitationMode(fakeContext(TENANT_A, { caps: {} }))).toBe("fallback");
    expect(
      elicitationMode(fakeContext(TENANT_A, { caps: { elicitation: { url: {} } } }))
    ).toBe("fallback");
    expect(
      elicitationMode(fakeContext(TENANT_A, { caps: { elicitation: {} } }))
    ).toBe("form");
  });

  it("hashes canonical arguments deterministically regardless of key order", async () => {
    expect(await canonicalArgsDigest({ a: 1, b: [2, 3] })).toBe(
      await canonicalArgsDigest({ b: [2, 3], a: 1 })
    );
    expect(await canonicalArgsDigest({ a: 1 })).not.toBe(
      await canonicalArgsDigest({ a: 2 })
    );
  });
});

describe("form-mode elicitation and refusals", () => {
  it("asks for the exact phrase in form mode and proceeds when it matches", async () => {
    const gate = gateFor(TENANT_A);
    const ctx = fakeContext(TENANT_A);
    const challenge = await gate.challenge({
      tool: "remove_member",
      args: { target_user_id: "user-42" },
      ctx,
      summary: "Remove user 'user-42' from your company.",
      expectedPhrase: "user-42",
    });
    expect(challenge).not.toBeNull();
    expect((challenge as any).resultType).toBe("input_required");
    const elicit = (challenge as any).inputRequests[CONFIRMATION_INPUT_KEY];
    expect(elicit.method).toBe("elicitation/create");
    expect(elicit.params.mode).toBe("form");
    expect(elicit.params.message).toContain("Remove user 'user-42'");
    expect(elicit.params.message).toContain('Type "user-42"');
    // No passwords, tokens or payment fields in the form schema.
    expect(Object.keys(elicit.params.requestedSchema.properties)).toEqual([
      "phrase",
    ]);
    const state = (challenge as any).requestState;
    expect(typeof state).toBe("string");

    const verified = await gate.verifyEchoedState(state, ctx);
    const accepted = await gate.challenge({
      tool: "remove_member",
      args: { target_user_id: "user-42" },
      ctx: fakeContext(TENANT_A, {
        state: verified,
        inputResponses: elicitResponse("user-42"),
      }),
      summary: "Remove user 'user-42' from your company.",
      expectedPhrase: "user-42",
    });
    expect(accepted).toBeNull();
  });

  it("refuses a wrong phrase, a declined/cancelled elicitation and a missing response", async () => {
    const gate = gateFor(TENANT_A);
    const ctx = fakeContext(TENANT_A);
    const challenge = (await gate.challenge({
      tool: "clear_draft",
      args: {},
      ctx,
      summary: "Delete your draft.",
      expectedPhrase: "CLEAR",
    })) as any;
    const verified = await gate.verifyEchoedState(challenge.requestState, ctx);
    const base = {
      tool: "clear_draft",
      args: {},
      summary: "Delete your draft.",
      expectedPhrase: "CLEAR",
    };
    const wrong = await gate.challenge({
      ...base,
      ctx: fakeContext(TENANT_A, {
        state: verified,
        inputResponses: elicitResponse("DELETE"),
      }),
    });
    expect((wrong as any).isError).toBe(true);
    expect((wrong as any).content[0].text).toContain("Nothing was changed");

    const declined = await gate.challenge({
      ...base,
      ctx: fakeContext(TENANT_A, {
        state: verified,
        inputResponses: {
          [CONFIRMATION_INPUT_KEY]: { action: "decline" },
        },
      }),
    });
    expect((declined as any).isError).toBe(true);

    const cancelled = await gate.challenge({
      ...base,
      ctx: fakeContext(TENANT_A, {
        state: verified,
        inputResponses: {
          [CONFIRMATION_INPUT_KEY]: { action: "cancel" },
        },
      }),
    });
    expect((cancelled as any).isError).toBe(true);
  });

  it("refuses a retry whose requestState is missing", async () => {
    const gate = gateFor(TENANT_A);
    const res = await gate.challenge({
      tool: "clear_draft",
      args: {},
      ctx: fakeContext(TENANT_A, {
        inputResponses: elicitResponse("CLEAR"),
      }),
      summary: "Delete your draft.",
      expectedPhrase: "CLEAR",
    });
    expect((res as any).isError).toBe(true);
    expect((res as any).content[0].text).toContain("missing");
  });

  it("refuses a changed or tampered requestState", async () => {
    const gate = gateFor(TENANT_A);
    const ctx = fakeContext(TENANT_A);
    const challenge = (await gate.challenge({
      tool: "clear_draft",
      args: {},
      ctx,
      summary: "Delete your draft.",
      expectedPhrase: "CLEAR",
    })) as any;
    await expect(
      gate.verifyEchoedState(challenge.requestState.slice(0, -2) + "xx", ctx)
    ).rejects.toThrow("mac");
  });

  it("refuses an expired requestState", async () => {
    const gate = gateFor(TENANT_A, -5);
    const ctx = fakeContext(TENANT_A);
    const challenge = (await gate.challenge({
      tool: "clear_draft",
      args: {},
      ctx,
      summary: "Delete your draft.",
      expectedPhrase: "CLEAR",
    })) as any;
    await expect(
      gate.verifyEchoedState(challenge.requestState, ctx)
    ).rejects.toThrow("expired");
  });

  it("refuses a confirmation replayed by another user in the same company", async () => {
    const gate = gateFor(TENANT_A);
    const ctx = fakeContext(TENANT_A);
    const challenge = (await gate.challenge({
      tool: "clear_draft",
      args: {},
      ctx,
      summary: "Delete your draft.",
      expectedPhrase: "CLEAR",
    })) as any;
    await expect(
      gate.verifyEchoedState(challenge.requestState, fakeContext(USER_B_SAME_COMPANY))
    ).rejects.toThrow("bind");
  });

  it("refuses a confirmation replayed by a user from another company", async () => {
    const gate = gateFor(TENANT_A);
    const ctx = fakeContext(TENANT_A);
    const challenge = (await gate.challenge({
      tool: "clear_draft",
      args: {},
      ctx,
      summary: "Delete your draft.",
      expectedPhrase: "CLEAR",
    })) as any;
    await expect(
      gate.verifyEchoedState(challenge.requestState, fakeContext(TENANT_B))
    ).rejects.toThrow("bind");

    const otherGate = gateFor(TENANT_B);
    const replay = await otherGate.challenge({
      tool: "clear_draft",
      args: {},
      ctx: fakeContext(TENANT_B, {
        state: challenge.requestState,
        inputResponses: elicitResponse("CLEAR"),
      }),
      summary: "Delete your draft.",
      expectedPhrase: "CLEAR",
    });
    expect((replay as any).isError).toBe(true);
  });

  it("refuses state bound to a different role, client, method or elicitation mode", async () => {
    const gate = gateFor(TENANT_A);
    const ctx = fakeContext(TENANT_A);
    const challenge = (await gate.challenge({
      tool: "clear_draft",
      args: {},
      ctx,
      summary: "Delete your draft.",
      expectedPhrase: "CLEAR",
    })) as any;
    const state = challenge.requestState;
    await expect(
      gate.verifyEchoedState(state, fakeContext(MEMBER_A))
    ).rejects.toThrow("bind");
    await expect(
      gate.verifyEchoedState(
        state,
        fakeContext(TENANT_A, { clientId: "mcp-client-other" })
      )
    ).rejects.toThrow("bind");
    await expect(
      gate.verifyEchoedState(
        state,
        fakeContext(TENANT_A, { caps: NO_ELICITATION_CAPS })
      )
    ).rejects.toThrow("bind");
    await expect(
      gate.verifyEchoedState(state, fakeContext(TENANT_A, { method: "prompts/get" }))
    ).rejects.toThrow("bind");
  });

  it("refuses state replayed on a different tool or with changed arguments", async () => {
    const gate = gateFor(TENANT_A);
    const ctx = fakeContext(TENANT_A);
    const challenge = (await gate.challenge({
      tool: "remove_member",
      args: { target_user_id: "user-42" },
      ctx,
      summary: "Remove user 'user-42'.",
      expectedPhrase: "user-42",
    })) as any;
    const verified = await gate.verifyEchoedState(challenge.requestState, ctx);
    const differentTool = await gate.challenge({
      tool: "add_policy_document",
      args: { documentId: "user-42" },
      ctx: fakeContext(TENANT_A, {
        state: verified,
        inputResponses: elicitResponse("user-42"),
      }),
      summary: "Remove user 'user-42'.",
      expectedPhrase: "user-42",
    });
    expect((differentTool as any).isError).toBe(true);

    const changedArgs = await gate.challenge({
      tool: "remove_member",
      args: { target_user_id: "user-99" },
      ctx: fakeContext(TENANT_A, {
        state: verified,
        inputResponses: elicitResponse("user-42"),
      }),
      summary: "Remove user 'user-42'.",
      expectedPhrase: "user-42",
    });
    expect((changedArgs as any).isError).toBe(true);
  });
});

describe("two-call fallback (clients without elicitation)", () => {
  it("returns a summary and sealed token, then accepts the matching phrase", async () => {
    const gate = gateFor(TENANT_A);
    const ctx = fakeContext(TENANT_A, { caps: NO_ELICITATION_CAPS });
    const first = (await gate.challenge({
      tool: "clear_draft",
      args: {},
      ctx,
      summary: "Delete your draft.",
      expectedPhrase: "CLEAR",
    })) as any;
    expect(first.isError).toBe(true);
    expect(first.structuredContent.status).toBe("confirmation_required");
    const token = first.structuredContent[CONFIRMATION_TOKEN_FIELD];
    expect(typeof token).toBe("string");
    expect(first.content[0].text).toContain("Delete your draft.");
    expect(first.content[0].text).toContain('"CLEAR"');

    const second = await gate.challenge({
      tool: "clear_draft",
      args: {
        [CONFIRMATION_TOKEN_FIELD]: token,
        [CONFIRMATION_PHRASE_FIELD]: "CLEAR",
      },
      ctx,
      summary: "Delete your draft.",
      expectedPhrase: "CLEAR",
    });
    expect(second).toBeNull();
  });

  it("refuses a fallback retry with wrong phrase, changed args, missing fields or another company's user", async () => {
    const gate = gateFor(TENANT_A);
    const ctx = fakeContext(TENANT_A, { caps: NO_ELICITATION_CAPS });
    const first = (await gate.challenge({
      tool: "remove_member",
      args: { target_user_id: "user-42" },
      ctx,
      summary: "Remove user 'user-42'.",
      expectedPhrase: "user-42",
    })) as any;
    const token = first.structuredContent[CONFIRMATION_TOKEN_FIELD];
    const base = {
      tool: "remove_member",
      summary: "Remove user 'user-42'.",
      expectedPhrase: "user-42",
      ctx,
    };

    expect(
      (
        await gate.challenge({
          ...base,
          args: {
            target_user_id: "user-42",
            [CONFIRMATION_TOKEN_FIELD]: token,
            [CONFIRMATION_PHRASE_FIELD]: "wrong",
          },
        }) as any
      ).isError
    ).toBe(true);

    expect(
      (
        await gate.challenge({
          ...base,
          args: {
            target_user_id: "user-99",
            [CONFIRMATION_TOKEN_FIELD]: token,
            [CONFIRMATION_PHRASE_FIELD]: "user-42",
          },
        }) as any
      ).isError
    ).toBe(true);

    expect(
      (
        await gate.challenge({
          ...base,
          args: { target_user_id: "user-42", [CONFIRMATION_TOKEN_FIELD]: token },
        }) as any
      ).isError
    ).toBe(true);

    expect(
      (
        await gate.challenge({
          ...base,
          args: {
            target_user_id: "user-42",
            [CONFIRMATION_TOKEN_FIELD]: token + "x",
            [CONFIRMATION_PHRASE_FIELD]: "user-42",
          },
        }) as any
      ).isError
    ).toBe(true);

    // Replay by a user from another company: bind mismatch.
    const otherTenantCtx = fakeContext(TENANT_B, {
      caps: NO_ELICITATION_CAPS,
    });
    expect(
      (
        await gateFor(TENANT_B).challenge({
          ...base,
          ctx: otherTenantCtx,
          args: {
            target_user_id: "user-42",
            [CONFIRMATION_TOKEN_FIELD]: token,
            [CONFIRMATION_PHRASE_FIELD]: "user-42",
          },
        }) as any
      ).isError
    ).toBe(true);
  });
});

describe("end-to-end MCP tools/call confirmation", () => {
  it("returns input_required, then refuses bad replays and executes a valid retry", async () => {
    const gate = gateFor(TENANT_A);
    const first = await sendTool(TENANT_A, gate, "clear_draft", {});
    expect(first.body.result.resultType).toBe("input_required");
    const elicit = first.body.result.inputRequests[CONFIRMATION_INPUT_KEY];
    expect(elicit.params.mode).toBe("form");
    expect(elicit.params.message).toContain('Type "CLEAR"');
    const state = first.body.result.requestState as string;

    // Missing requestState on retry.
    const missing = await sendTool(TENANT_A, gate, "clear_draft", {}, {
      inputResponses: elicitResponse("CLEAR"),
    });
    expect(missing.body.result.isError, "missing state").toBe(true);
    expect(missing.body.result.content[0].text).toContain("missing");

    // Tampered requestState.
    const tampered = await sendTool(TENANT_A, gate, "clear_draft", {}, {
      requestState: state.slice(0, -2) + "xx",
      inputResponses: elicitResponse("CLEAR"),
    });
    expect(tampered.body.error?.code, "tampered state").toBe(-32602);

    // Another company replaying the same state.
    const crossTenant = await sendTool(TENANT_B, gateFor(TENANT_B), "clear_draft", {}, {
      requestState: state,
      inputResponses: elicitResponse("CLEAR"),
    });
    expect(crossTenant.body.error?.code, "cross-tenant replay").toBe(-32602);

    // Wrong phrase with valid state: tool-level refusal, no mutation.
    const wrongPhrase = await sendTool(TENANT_A, gate, "clear_draft", {}, {
      requestState: state,
      inputResponses: elicitResponse("DELETE"),
    });
    expect(wrongPhrase.body.result.isError).toBe(true);
    expect(wrongPhrase.body.result.content[0].text).toContain("Nothing was changed");

    // Valid retry executes the tool.
    const ok = await sendTool(TENANT_A, gate, "clear_draft", {}, {
      requestState: state,
      inputResponses: elicitResponse("CLEAR"),
    });
    expect(ok.body.error).toBeUndefined();
    expect(ok.body.result.isError).toBeUndefined();
    // The tool actually ran; with no draft stored it reports no draft cleared.
    expect(ok.body.result.content[0].text).toContain("no draft order to clear");
  });

  it("runs the two-call fallback over MCP tools/call", async () => {
    const gate = gateFor(TENANT_A);
    const first = await sendTool(TENANT_A, gate, "clear_draft", {}, {
      caps: NO_ELICITATION_CAPS,
    });
    expect(first.body.result.resultType ?? "complete").toBe("complete");
    expect(first.body.result.inputRequests).toBeUndefined();
    expect(first.body.result.isError).toBe(true);
    expect(first.body.result.structuredContent.status).toBe("confirmation_required");
    const token = first.body.result.structuredContent[CONFIRMATION_TOKEN_FIELD];

    const wrong = await sendTool(
      TENANT_A,
      gate,
      "clear_draft",
      {
        [CONFIRMATION_TOKEN_FIELD]: token,
        [CONFIRMATION_PHRASE_FIELD]: "NO",
      },
      { caps: NO_ELICITATION_CAPS }
    );
    expect(wrong.body.result.isError).toBe(true);

    const ok = await sendTool(
      TENANT_A,
      gate,
      "clear_draft",
      {
        [CONFIRMATION_TOKEN_FIELD]: token,
        [CONFIRMATION_PHRASE_FIELD]: "CLEAR",
      },
      { caps: NO_ELICITATION_CAPS }
    );
    expect(ok.body.error).toBeUndefined();
    expect(ok.body.result.isError).toBeUndefined();
    // The tool actually ran; with no draft stored it reports no draft cleared.
    expect(ok.body.result.content[0].text).toContain("no draft order to clear");
  });
});

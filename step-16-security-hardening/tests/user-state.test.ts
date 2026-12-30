import { describe, it, expect } from "vitest";
import type { QueryResult } from "pg";
import { buildMcpHandler, type MCPAuthContext } from "../src/index";
import { tenantObjectName, type TenantDb, type TenantTx } from "../src/tenant";
import {
  SUBMIT_ALARM_RETRY_MS,
  SUBMIT_CLAIM_STALE_MS,
  DRAFT_TTL_MS,
  READ_RATE_LIMIT,
  READ_RATE_WINDOW_MS,
  WRITE_RATE_LIMIT,
  WRITE_RATE_WINDOW_MS,
} from "../src/user-state";
import { createMemoryUserState } from "./helpers/memory-user-state";

// Step 16: per-user draft + write/read-tool rate-limit tests.
//
// UserStateCore is tested over the in-memory storage fake, and the tools are
// tested through buildMcpHandler with a scripted TenantDb that behaves like the
// sales tables for createOrder/findOrderByDraftId. That lets us simulate a
// committed order whose response was lost, a unique-index race, a failed
// lookup, a retry after success, two concurrent submits, and the shared
// 20-writes-per-minute budget without touching a real database.

const CONTEXT: MCPAuthContext = {
  orgId: "org-user-state",
  userId: "user-state-1",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};

const CUSTOMER_ID = "cust-draft-1";
const CUSTOMER_NAME = "Dana Draft";
const STAPLER_ID = "prod-stapler";
const PAPER_ID = "prod-paper";
const ORDER_DATE = "2026-12-22";

const PRODUCTS = new Map<string, { name: string; price_cents: number }>([
  [STAPLER_ID, { name: "Stapler", price_cents: 1800 }],
  [PAPER_ID, { name: "Paper Pack", price_cents: 650 }],
]);

interface FakeOrderItem {
  product_id: string;
  product_name: string;
  quantity: number;
  unit_price_cents: number;
}

interface FakeOrder {
  order_id: string;
  order_date: string;
  status: string;
  customer_id: string;
  customer_name: string;
  draft_id: string | null;
  items: FakeOrderItem[];
}

function asQueryResult(rows: Array<Record<string, unknown>>): QueryResult {
  return { rows, rowCount: rows.length, fields: [] } as unknown as QueryResult;
}

interface CreateGate {
  entered: Promise<void>;
  markEntered: () => void;
  release: () => void;
  released: Promise<void>;
}

function createFakeSalesDb() {
  const orders: FakeOrder[] = [];
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  let failAfterCommit = 0;
  let failCreate = false;
  let failLookup = false;
  let gate: CreateGate | null = null;

  function holdNextCreate() {
    let markEntered!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    gate = { entered, markEntered, release, released };
    return { entered, release };
  }

  function seedOrderForDraft(
    draftId: string,
    orderId: string,
    items: Array<{ product_id: string; quantity: number }> = [
      { product_id: STAPLER_ID, quantity: 2 },
    ]
  ): FakeOrder {
    const order: FakeOrder = {
      order_id: orderId,
      order_date: ORDER_DATE,
      status: "pending",
      customer_id: CUSTOMER_ID,
      customer_name: CUSTOMER_NAME,
      draft_id: draftId,
      items: items.map((item) => {
        const product = PRODUCTS.get(item.product_id);
        if (!product) throw new Error(`unknown test product ${item.product_id}`);
        return {
          product_id: item.product_id,
          product_name: product.name,
          quantity: item.quantity,
          unit_price_cents: product.price_cents,
        };
      }),
    };
    orders.push(order);
    return order;
  }

  const tenantDb: TenantDb = {
    async forTenant<T>(
      _ctx: { orgId: string },
      fn: (tx: TenantTx) => Promise<T>
    ): Promise<T> {
      const pending: FakeOrder[] = [];
      const tx: TenantTx = {
        async query(sql: string, params: unknown[] = []): Promise<QueryResult> {
          const text = sql.replace(/\s+/g, " ").trim().toLowerCase();
          calls.push({ sql: text, params });

          if (text.includes("insert into orders")) {
            if (failCreate) {
              failCreate = false;
              throw new Error("simulated insert failure before commit");
            }
            if (gate) {
              const current = gate;
              gate = null;
              current.markEntered();
              await current.released;
            }
            const orderId = String(params[1]);
            const customerId = String(params[2]);
            const draftId =
              params[3] === null || params[3] === undefined
                ? null
                : String(params[3]);
            if (
              draftId !== null &&
              [...orders, ...pending].some((o) => o.draft_id === draftId)
            ) {
              const dup = new Error(
                'duplicate key value violates unique constraint "orders_org_draft_id_unique"'
              ) as Error & { code?: string; constraint?: string };
              dup.code = "23505";
              dup.constraint = "orders_org_draft_id_unique";
              throw dup;
            }
            pending.push({
              order_id: orderId,
              order_date: ORDER_DATE,
              status: "pending",
              customer_id: customerId,
              customer_name:
                customerId === CUSTOMER_ID ? CUSTOMER_NAME : "Unknown",
              draft_id: draftId,
              items: [],
            });
            return asQueryResult([
              { order_date: ORDER_DATE, status: "pending" },
            ]);
          }

          if (text.includes("insert into order_items")) {
            const orderId = String(params[1]);
            const order = [...pending, ...orders].find(
              (o) => o.order_id === orderId
            );
            if (!order) {
              throw new Error("insert into order_items has no order transaction");
            }
            const productId = String(params[2]);
            const product = PRODUCTS.get(productId);
            order.items.push({
              product_id: productId,
              product_name: product?.name ?? productId,
              quantity: Number(params[3]),
              unit_price_cents: Number(params[4]),
            });
            return asQueryResult([]);
          }

          if (text.includes("from customers")) {
            const customerId = String(params[1]);
            return asQueryResult(
              customerId === CUSTOMER_ID
                ? [{ customer_id: CUSTOMER_ID, name: CUSTOMER_NAME }]
                : []
            );
          }

          if (text.includes("from products")) {
            const ids = Array.isArray(params[1])
              ? (params[1] as string[])
              : [];
            return asQueryResult(
              ids
                .filter((id) => PRODUCTS.has(id))
                .map((id) => {
                  const product = PRODUCTS.get(id)!;
                  return {
                    product_id: id,
                    name: product.name,
                    price_cents: product.price_cents,
                  };
                })
            );
          }

          if (text.includes("from orders o")) {
            if (failLookup) {
              failLookup = false;
              throw new Error("simulated order lookup failure");
            }
            const draftId = String(params[1]);
            const order = orders.find((o) => o.draft_id === draftId);
            if (!order) return asQueryResult([]);
            return asQueryResult([
              {
                order_id: order.order_id,
                order_date: order.order_date,
                status: order.status,
                customer_id: order.customer_id,
                customer_name: order.customer_name,
              },
            ]);
          }

          if (text.includes("from order_items oi")) {
            const orderId = String(params[1]);
            const order = orders.find((o) => o.order_id === orderId);
            return asQueryResult(
              (order?.items ?? []).map((item) => ({
                product_id: item.product_id,
                product_name: item.product_name,
                quantity: item.quantity,
                unit_price_cents: item.unit_price_cents,
              }))
            );
          }

          throw new Error(`unexpected SQL in fake sales db: ${text}`);
        },
      };

      const value = await fn(tx);
      // The transaction succeeded: commit its orders before the caller sees
      // the return value. failAfterCommit models a response lost or an error
      // raised after the database commit.
      orders.push(...pending);
      if (failAfterCommit > 0) {
        failAfterCommit = 0;
        throw new Error("connection dropped after commit");
      }
      return value;
    },
  };

  return {
    tenantDb,
    orders,
    calls,
    seedOrderForDraft,
    holdNextCreate,
    failAfterNextCommit() {
      failAfterCommit = 1;
    },
    failNextCreate() {
      failCreate = true;
    },
    failNextLookup() {
      failLookup = true;
    },
  };
}

function stubD1(): D1Database {
  return {
    prepare: () => ({
      bind: () => ({
        all: async () => ({ results: [] }),
        first: async () => null,
      }),
    }),
  } as unknown as D1Database;
}

function parseMcpResponse(body: string): any {
  if (body.includes("data: ")) {
    const line = body.split("\n").find((l) => l.trim().startsWith("data: "));
    return line
      ? JSON.parse(line.trim().slice(6))
      : { error: { code: -32603, message: "No data line" } };
  }
  return JSON.parse(body);
}

function createDraftEnv() {
  const db = createFakeSalesDb();
  let clock = 1_000_000;
  const memory = createMemoryUserState({ now: () => clock });
  return {
    db,
    memory,
    userState: memory.userState,
    advance(ms: number) {
      clock += ms;
    },
  };
}

type DraftEnv = ReturnType<typeof createDraftEnv>;

async function rpcCall(
  env: DraftEnv,
  method: string,
  params: Record<string, unknown> = {},
  context: MCPAuthContext = CONTEXT,
  userState: DraftEnv["userState"] = env.userState
): Promise<any> {
  const handler = buildMcpHandler(
    context,
    env.db.tenantDb as never,
    stubD1(),
    { userState }
  );
  const res = await handler(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Host: "localhost",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params,
      }),
    }),
    {} as never,
    {} as never
  );
  const body = parseMcpResponse(await res.text());
  expect(body.error).toBeUndefined();
  expect(body.result).toBeDefined();
  return body.result;
}

async function toolCall(
  env: DraftEnv,
  name: string,
  args: Record<string, unknown> = {}
): Promise<any> {
  return rpcCall(env, "tools/call", { name, arguments: args });
}

async function toolCallAs(
  env: DraftEnv,
  context: MCPAuthContext,
  name: string,
  args: Record<string, unknown> = {},
  userState: DraftEnv["userState"] = env.userState
): Promise<any> {
  return rpcCall(env, "tools/call", { name, arguments: args }, context, userState);
}

async function listTools(env: DraftEnv): Promise<Map<string, any>> {
  const result = await rpcCall(env, "tools/list");
  return new Map<string, any>(
    (result.tools as any[]).map((tool) => [tool.name, tool])
  );
}

async function addCompleteDraft(env: DraftEnv): Promise<string> {
  const res = await toolCall(env, "add_to_draft", {
    customer_id: CUSTOMER_ID,
    items: [{ product_id: STAPLER_ID, quantity: 2 }],
  });
  expect(res.isError).toBeFalsy();
  return res.structuredContent.draft.draft_id as string;
}

function errorText(result: any): string {
  return String(result.content?.[0]?.text ?? "");
}

// ============================================================================
// UserStateCore over in-memory storage
// ============================================================================

describe("UserStateCore rate limit", () => {
  it("allows 20 write calls in a rolling 60 seconds and rejects the 21st", async () => {
    let clock = 1_000_000;
    const { core } = createMemoryUserState({ now: () => clock });

    for (let i = 0; i < WRITE_RATE_LIMIT; i++) {
      await expect(core.checkWriteRateLimit()).resolves.toMatchObject({
        allowed: true,
      });
    }

    const blocked = await core.checkWriteRateLimit();
    expect(blocked).toEqual({
      allowed: false,
      retry_after_seconds: Math.ceil(WRITE_RATE_WINDOW_MS / 1000),
    });

    clock += WRITE_RATE_WINDOW_MS - 1;
    const stillBlocked = await core.checkWriteRateLimit();
    expect(stillBlocked).toEqual({ allowed: false, retry_after_seconds: 1 });

    clock += 1;
    await expect(core.checkWriteRateLimit()).resolves.toMatchObject({
      allowed: true,
    });
  });

  it("admits exactly 20 of 30 truly simultaneous calls and rejects the rest", async () => {
    const clock = 1_000_000;
    const { core } = createMemoryUserState({ now: () => clock });

    // Start all 30 checks before awaiting any of them, so they race for the
    // same slot. The core's lock must let exactly WRITE_RATE_LIMIT through.
    const results = await Promise.all(
      Array.from({ length: 30 }, () => core.checkWriteRateLimit())
    );

    const allowed = results.filter((result) => result.allowed);
    const blocked = results.filter((result) => !result.allowed);
    expect(allowed).toHaveLength(WRITE_RATE_LIMIT);
    expect(blocked).toHaveLength(10);
    for (const result of blocked) {
      expect(result).toEqual({
        allowed: false,
        retry_after_seconds: Math.ceil(WRITE_RATE_WINDOW_MS / 1000),
      });
    }
  });

  it("allows 60 read calls in a rolling 60 seconds and rejects the 61st separately from writes", async () => {
    let clock = 1_000_000;
    const { core } = createMemoryUserState({ now: () => clock });

    for (let i = 0; i < READ_RATE_LIMIT; i++) {
      await expect(core.checkReadRateLimit()).resolves.toMatchObject({
        allowed: true,
      });
    }

    const blocked = await core.checkReadRateLimit();
    expect(blocked).toEqual({
      allowed: false,
      retry_after_seconds: Math.ceil(READ_RATE_WINDOW_MS / 1000),
    });
    // The write budget has its own counter and is still untouched.
    await expect(core.checkWriteRateLimit()).resolves.toMatchObject({
      allowed: true,
    });

    clock += READ_RATE_WINDOW_MS - 1;
    const stillBlocked = await core.checkReadRateLimit();
    expect(stillBlocked).toEqual({ allowed: false, retry_after_seconds: 1 });

    clock += 1;
    await expect(core.checkReadRateLimit()).resolves.toMatchObject({
      allowed: true,
    });
  });

  it("admits exactly 60 of 70 truly simultaneous read calls and rejects the rest", async () => {
    const clock = 1_000_000;
    const { core } = createMemoryUserState({ now: () => clock });

    const results = await Promise.all(
      Array.from({ length: 70 }, () => core.checkReadRateLimit())
    );

    const allowed = results.filter((result) => result.allowed);
    const blocked = results.filter((result) => !result.allowed);
    expect(allowed).toHaveLength(READ_RATE_LIMIT);
    expect(blocked).toHaveLength(10);
    for (const result of blocked) {
      expect(result).toEqual({
        allowed: false,
        retry_after_seconds: Math.ceil(READ_RATE_WINDOW_MS / 1000),
      });
    }
  });
});

describe("UserStateCore draft and submit claim", () => {
  it("merges duplicate lines, caps one line at 1000, and caps a draft at 50 lines", async () => {
    let clock = 1_000_000;
    const { core } = createMemoryUserState({ now: () => clock });

    const first = await core.addToDraft({
      items: [{ product_id: STAPLER_ID, quantity: 600 }],
    });
    expect(first.ok).toBe(true);

    const tooMany = await core.addToDraft({
      items: [{ product_id: STAPLER_ID, quantity: 401 }],
    });
    expect(tooMany).toMatchObject({ ok: false, reason: "validation" });
    if (!tooMany.ok) expect(tooMany.message).toContain("1000");

    const merged = await core.addToDraft({
      items: [{ product_id: STAPLER_ID, quantity: 100 }],
    });
    expect(merged.ok).toBe(true);
    if (merged.ok) {
      expect(merged.draft.items).toEqual([
        { product_id: STAPLER_ID, quantity: 700 },
      ]);
    }

    // Fill the draft to 50 lines, then adding one more line is rejected.
    const items = Array.from({ length: 49 }, (_, index) => ({
      product_id: `prod-extra-${index}`,
      quantity: 1,
    }));
    const started = await core.addToDraft({ items });
    expect(started.ok).toBe(true);
    if (started.ok) expect(started.draft.items).toHaveLength(50);
    const overflow = await core.addToDraft({
      items: [{ product_id: "prod-extra-50", quantity: 1 }],
    });
    expect(overflow).toMatchObject({ ok: false, reason: "validation" });
    if (!overflow.ok) expect(overflow.message).toContain("50");
  });

  it("treats a claim as stale at exactly 120,000 ms and protects release by claim time", async () => {
    let clock = 1_000_000;
    const { core } = createMemoryUserState({ now: () => clock });

    await core.addToDraft({
      customer_id: CUSTOMER_ID,
      items: [{ product_id: STAPLER_ID, quantity: 1 }],
    });
    const claimed = await core.claimSubmit();
    expect(claimed.status).toBe("claimed");
    if (claimed.status !== "claimed") return;
    const claimedAt = claimed.draft.claimed_at!;
    expect(claimedAt).toBe(clock);

    const busy = await core.claimSubmit();
    expect(busy.status).toBe("in_progress");

    clock += SUBMIT_CLAIM_STALE_MS - 1;
    const almost = await core.claimSubmit();
    expect(almost.status).toBe("in_progress");

    clock += 1;
    const stale = await core.claimSubmit();
    expect(stale.status).toBe("stale_claim");
    if (stale.status !== "stale_claim") return;
    expect(stale.claimed_at).toBe(claimedAt);

    // A different claim time must not release the current claim.
    expect(await core.releaseClaim(claimed.draft.id, claimedAt + 1)).toBe(false);
    expect((await core.getDraft())?.status).toBe("submitting");

    expect(await core.releaseClaim(claimed.draft.id, claimedAt)).toBe(true);
    expect((await core.getDraft())?.status).toBe("draft");
    expect((await core.claimSubmit()).status).toBe("claimed");
  });

  it("never deletes a submitting draft in the alarm and retries in 10 minutes", async () => {
    let clock = 1_000_000;
    const memory = createMemoryUserState({ now: () => clock });
    const { core } = memory;

    await core.addToDraft({
      customer_id: CUSTOMER_ID,
      items: [{ product_id: STAPLER_ID, quantity: 1 }],
    });
    const claimed = await core.claimSubmit();
    expect(claimed.status).toBe("claimed");

    clock += DRAFT_TTL_MS + 1_000;
    await core.handleAlarm();
    expect((await core.getDraft())?.status).toBe("submitting");
    expect(memory.alarms[memory.alarms.length - 1]).toBe(
      clock + SUBMIT_ALARM_RETRY_MS
    );

    // An idle draft is deleted after the 24-hour TTL.
    const idle = createMemoryUserState({ now: () => clock });
    await idle.core.addToDraft({
      customer_id: CUSTOMER_ID,
      items: [{ product_id: STAPLER_ID, quantity: 1 }],
    });
    clock += DRAFT_TTL_MS;
    await idle.core.handleAlarm();
    expect(await idle.core.getDraft()).toBeNull();
  });

  it("schedules the alarm 24 hours after the last edit and reschedules if it fires early", async () => {
    let clock = 1_000_000;
    const memory = createMemoryUserState({ now: () => clock });
    const { core } = memory;

    await core.addToDraft({
      customer_id: CUSTOMER_ID,
      items: [{ product_id: STAPLER_ID, quantity: 1 }],
    });
    expect(memory.alarms[memory.alarms.length - 1]).toBe(
      clock + DRAFT_TTL_MS
    );

    // Editing the draft pushes the 24-hour expiry out.
    clock += DRAFT_TTL_MS - 1_000;
    await core.addToDraft({
      items: [{ product_id: PAPER_ID, quantity: 1 }],
    });
    expect(memory.alarms[memory.alarms.length - 1]).toBe(
      clock + DRAFT_TTL_MS
    );

    // One millisecond before expiry the draft stays and the alarm is rescheduled.
    clock += DRAFT_TTL_MS - 1;
    await core.handleAlarm();
    expect(await core.getDraft()).not.toBeNull();
    expect((await core.getDraft())?.items).toHaveLength(2);
    expect(memory.alarms[memory.alarms.length - 1]).toBe(clock + 1);

    clock += 1;
    await core.handleAlarm();
    expect(await core.getDraft()).toBeNull();
  });
});

// ============================================================================
// Draft tool annotations
// ============================================================================

describe("draft tool annotations", () => {
  it("marks view_draft read-only and the write tools for editing, clearing and submitting", async () => {
    const tools = await listTools(createDraftEnv());

    expect(tools.get("add_to_draft").annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(tools.get("view_draft").annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(tools.get("clear_draft").annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(tools.get("submit_draft").annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });
});

// ============================================================================
// Draft tools and idempotent submit_draft
// ============================================================================

describe("draft tools", () => {
  it("validates add_to_draft, merges lines, and lets view_draft read the current draft", async () => {
    const env = createDraftEnv();

    const empty = await toolCall(env, "add_to_draft", {});
    expect(empty.isError).toBe(true);
    expect(errorText(empty)).toContain("Provide customer_id, items, or both");

    const first = await toolCall(env, "add_to_draft", {
      customer_id: CUSTOMER_ID,
      items: [{ product_id: STAPLER_ID, quantity: 2 }],
    });
    expect(first.isError).toBeFalsy();
    expect(first.structuredContent).toMatchObject({
      cacheScope: "private",
      draft: {
        customer_id: CUSTOMER_ID,
        status: "draft",
        items: [{ product_id: STAPLER_ID, quantity: 2 }],
      },
    });
    const draftId = first.structuredContent.draft.draft_id as string;

    const merged = await toolCall(env, "add_to_draft", {
      items: [{ product_id: STAPLER_ID, quantity: 3 }],
    });
    expect(merged.isError).toBeFalsy();
    expect(merged.structuredContent.draft).toMatchObject({
      draft_id: draftId,
      customer_id: CUSTOMER_ID,
      items: [{ product_id: STAPLER_ID, quantity: 5 }],
    });

    const viewed = await toolCall(env, "view_draft", {});
    expect(viewed.isError).toBeFalsy();
    expect(viewed.structuredContent).toMatchObject({
      cacheScope: "private",
      draft: {
        draft_id: draftId,
        customer_id: CUSTOMER_ID,
        items: [{ product_id: STAPLER_ID, quantity: 5 }],
        status: "draft",
      },
    });
  });

  it("fix 2: a retry after a successful submit returns the same order until a new draft starts", async () => {
    const env = createDraftEnv();
    const draftId = await addCompleteDraft(env);

    const submitted = await toolCall(env, "submit_draft", {});
    expect(submitted.isError).toBeFalsy();
    const firstOrderId = submitted.structuredContent.order_id as string;
    expect(submitted.structuredContent).toMatchObject({
      draft_id: draftId,
      status: "pending",
      customer_id: CUSTOMER_ID,
      customer_name: CUSTOMER_NAME,
      total_cents: 3600,
      cacheScope: "private",
    });
    expect(env.db.orders).toHaveLength(1);
    expect((await toolCall(env, "view_draft", {})).structuredContent.draft).toBeNull();

    // The draft is gone, but the last submission record keeps the retry
    // idempotent: no second order is created.
    const retry = await toolCall(env, "submit_draft", {});
    expect(retry.isError).toBeFalsy();
    expect(retry.structuredContent.order_id).toBe(firstOrderId);
    expect(retry.content[0].text).toContain("already created");
    expect(env.db.orders).toHaveLength(1);

    // Starting a new draft clears that record, so submit_draft now targets
    // the new draft and creates a new order.
    const newDraft = await toolCall(env, "add_to_draft", {
      customer_id: CUSTOMER_ID,
      items: [{ product_id: PAPER_ID, quantity: 1 }],
    });
    expect(newDraft.isError).toBeFalsy();
    const secondDraftId = newDraft.structuredContent.draft.draft_id as string;
    expect(secondDraftId).not.toBe(draftId);

    const secondSubmit = await toolCall(env, "submit_draft", {});
    expect(secondSubmit.isError).toBeFalsy();
    expect(secondSubmit.structuredContent.draft_id).toBe(secondDraftId);
    expect(secondSubmit.structuredContent.order_id).not.toBe(firstOrderId);
    expect(secondSubmit.content[0].text).toContain("created order");
    expect(env.db.orders).toHaveLength(2);
  });

  it("fix 1: checks Neon when createOrder may have committed and returns the saved order", async () => {
    const env = createDraftEnv();
    const draftId = await addCompleteDraft(env);
    env.db.failAfterNextCommit();

    const submitted = await toolCall(env, "submit_draft", {});
    expect(submitted.isError).toBeFalsy();
    expect(submitted.structuredContent).toMatchObject({
      draft_id: draftId,
      status: "pending",
      total_cents: 3600,
    });
    expect(submitted.content[0].text).toContain("already created");
    expect(env.db.orders).toHaveLength(1);
    expect(env.db.orders[0]!.order_id).toBe(submitted.structuredContent.order_id);
    expect((await toolCall(env, "view_draft", {})).structuredContent.draft).toBeNull();

    // The last submission was recorded, so another retry is also idempotent.
    const retry = await toolCall(env, "submit_draft", {});
    expect(retry.isError).toBeFalsy();
    expect(retry.structuredContent.order_id).toBe(
      submitted.structuredContent.order_id
    );
    expect(env.db.orders).toHaveLength(1);
  });

  it("fix 1: a unique violation on draft_id returns the existing order", async () => {
    const env = createDraftEnv();
    const draftId = await addCompleteDraft(env);
    env.db.seedOrderForDraft(draftId, "order-already-there");

    const submitted = await toolCall(env, "submit_draft", {});
    expect(submitted.isError).toBeFalsy();
    expect(submitted.structuredContent).toMatchObject({
      order_id: "order-already-there",
      draft_id: draftId,
      customer_name: CUSTOMER_NAME,
      total_cents: 3600,
    });
    expect(submitted.content[0].text).toContain("already created");
    expect(env.db.orders).toHaveLength(1);
    expect((await toolCall(env, "view_draft", {})).structuredContent.draft).toBeNull();
  });

  it("fix 1: leaving the draft submitting when the recovery lookup fails, then recovering when the claim is stale", async () => {
    const env = createDraftEnv();
    const draftId = await addCompleteDraft(env);
    env.db.failAfterNextCommit();
    env.db.failNextLookup();

    const first = await toolCall(env, "submit_draft", {});
    expect(first.isError).toBe(true);
    expect(errorText(first)).toContain("remains marked submitting");
    expect(env.db.orders).toHaveLength(1);

    const stuck = await toolCall(env, "view_draft", {});
    expect(stuck.isError).toBeFalsy();
    expect(stuck.structuredContent.draft).toMatchObject({
      draft_id: draftId,
      status: "submitting",
    });

    // One millisecond before the two-minute boundary a retry is still busy.
    env.advance(SUBMIT_CLAIM_STALE_MS - 1);
    const busy = await toolCall(env, "submit_draft", {});
    expect(busy.isError).toBe(true);
    expect(errorText(busy)).toContain("already submitting this draft");
    expect(env.db.orders).toHaveLength(1);

    // At exactly 120,000 ms the stale claim checks Neon, finds the committed
    // order, records it as submitted, and clears the draft without duplicating.
    env.advance(1);
    const recovered = await toolCall(env, "submit_draft", {});
    expect(recovered.isError).toBeFalsy();
    expect(recovered.structuredContent.order_id).toBe(
      env.db.orders[0]!.order_id
    );
    expect(recovered.structuredContent.draft_id).toBe(draftId);
    expect(recovered.content[0].text).toContain("already created");
    expect(env.db.orders).toHaveLength(1);
    expect((await toolCall(env, "view_draft", {})).structuredContent.draft).toBeNull();
  });

  it("fix 1: releases the claim when the failed create did not save an order", async () => {
    const env = createDraftEnv();
    const draftId = await addCompleteDraft(env);
    env.db.failNextCreate();

    const failed = await toolCall(env, "submit_draft", {});
    expect(failed.isError).toBe(true);
    expect(errorText(failed)).toContain("Could not submit the draft");
    expect(env.db.orders).toHaveLength(0);

    const editable = await toolCall(env, "add_to_draft", {
      items: [{ product_id: PAPER_ID, quantity: 1 }],
    });
    expect(editable.isError).toBeFalsy();
    expect(editable.structuredContent.draft).toMatchObject({
      draft_id: draftId,
      status: "draft",
    });

    const retried = await toolCall(env, "submit_draft", {});
    expect(retried.isError).toBeFalsy();
    expect(retried.content[0].text).toContain("created order");
    expect(env.db.orders).toHaveLength(1);
  });

  it("blocks a second submit and draft edits while the first submit is writing to Neon", async () => {
    const env = createDraftEnv();
    await addCompleteDraft(env);
    const gate = env.db.holdNextCreate();

    const pendingSubmit = toolCall(env, "submit_draft", {});
    await gate.entered;

    const second = await toolCall(env, "submit_draft", {});
    expect(second.isError).toBe(true);
    expect(errorText(second)).toContain("already submitting this draft");

    const edit = await toolCall(env, "add_to_draft", {
      items: [{ product_id: PAPER_ID, quantity: 1 }],
    });
    expect(edit.isError).toBe(true);
    expect(errorText(edit)).toContain("wait for it to finish");

    const cleared = await toolCall(env, "clear_draft", {});
    expect(cleared.isError).toBe(true);
    expect(errorText(cleared)).toContain("clears the draft when it finishes");

    gate.release();
    const first = await pendingSubmit;
    expect(first.isError).toBeFalsy();
    expect(first.content[0].text).toContain("created order");
    expect(env.db.orders).toHaveLength(1);
    expect((await toolCall(env, "view_draft", {})).structuredContent.draft).toBeNull();
  });

  it("shares one 20-per-minute write budget across write tools and does not count read tools", async () => {
    const env = createDraftEnv();
    env.advance(0);

    for (let i = 0; i < WRITE_RATE_LIMIT - 1; i++) {
      const cleared = await toolCall(env, "clear_draft", {});
      expect(cleared.isError).toBeFalsy();
    }

    // view_draft is read-only and does not consume the write budget.
    for (let i = 0; i < 5; i++) {
      const viewed = await toolCall(env, "view_draft", {});
      expect(viewed.isError).toBeFalsy();
      expect(viewed.structuredContent.draft).toBeNull();
    }

    // This is the 20th write call: submit_draft counts once, even though it
    // finds no draft to submit.
    const twentieth = await toolCall(env, "submit_draft", {});
    expect(twentieth.isError).toBe(true);
    expect(errorText(twentieth)).toContain("No draft order to submit");

    // The 21st write call, from any write tool, is refused with a clear retry.
    const blocked = await toolCall(env, "clear_draft", {});
    expect(blocked.isError).toBe(true);
    expect(errorText(blocked)).toContain(
      "Write limit reached: at most 20 write-tool calls per user every 60 seconds"
    );
    expect(errorText(blocked)).toContain("Try again in 60 seconds");

    const blockedAdd = await toolCall(env, "add_to_draft", {
      customer_id: CUSTOMER_ID,
      items: [{ product_id: STAPLER_ID, quantity: 1 }],
    });
    expect(blockedAdd.isError).toBe(true);
    expect(errorText(blockedAdd)).toContain("Write limit reached");
    expect((await env.memory.core.getDraft())).toBeNull();

    // The window slides: after 60 seconds the same write tool works again.
    env.advance(WRITE_RATE_WINDOW_MS);
    const allowed = await toolCall(env, "clear_draft", {});
    expect(allowed.isError).toBeFalsy();
  });

  it("checks the shared budget at the start of every write tool", async () => {
    const env = createDraftEnv();
    for (let i = 0; i < WRITE_RATE_LIMIT; i++) {
      const cleared = await toolCall(env, "clear_draft", {});
      expect(cleared.isError).toBeFalsy();
    }

    const writeTools: Array<[string, Record<string, unknown>]> = [
      [
        "add_policy_document",
        { document_id: "rate-test", text: "# Policy\n1. Test rule" },
      ],
      [
        "create_order",
        {
          customer_id: CUSTOMER_ID,
          items: [{ product_id: STAPLER_ID, quantity: 1 }],
        },
      ],
      ["update_company_settings", { currency: "USD" }],
      ["update_company_playbook", { monthly_sales_target_cents: 100 }],
      ["invite_member", { email: "x@example.com", role: "member" }],
      ["remove_member", { target_user_id: "user-2" }],
      ["add_to_draft", { customer_id: CUSTOMER_ID }],
      ["clear_draft", {}],
      ["submit_draft", {}],
    ];

    for (const [name, args] of writeTools) {
      const blocked = await toolCall(env, name, args);
      expect(blocked.isError).toBe(true);
      expect(errorText(blocked)).toContain(
        "Write limit reached: at most 20 write-tool calls per user every 60 seconds"
      );
      expect(errorText(blocked)).toContain("Try again in 60 seconds");
    }
  });

  it("allows only 20 of 25 simultaneous write tool calls", async () => {
    const env = createDraftEnv();

    // All 25 requests are sent before any response is awaited.
    const results = await Promise.all(
      Array.from({ length: 25 }, () => toolCall(env, "clear_draft", {}))
    );

    const succeeded = results.filter((result) => !result.isError);
    const rejected = results.filter((result) => result.isError);
    expect(succeeded).toHaveLength(WRITE_RATE_LIMIT);
    expect(rejected).toHaveLength(5);
    for (const result of rejected) {
      expect(errorText(result)).toContain(
        "Write limit reached: at most 20 write-tool calls per user every 60 seconds"
      );
      expect(errorText(result)).toContain("Try again in 60 seconds");
    }
  });

  it("shares one 60-per-minute read budget across read tools and refuses call 61 without affecting another user", async () => {
    const env = createDraftEnv();

    // 59 view_draft calls plus one open_order_form call use the same read
    // budget, so both read-only tools count toward the 60-call limit.
    for (let i = 0; i < READ_RATE_LIMIT - 1; i++) {
      const viewed = await toolCall(env, "view_draft", {});
      expect(viewed.isError).toBeFalsy();
    }
    const sixtieth = await toolCall(env, "open_order_form", {});
    expect(sixtieth.isError).toBeFalsy();

    const blocked = await toolCall(env, "open_order_form", {});
    expect(blocked.isError).toBe(true);
    expect(errorText(blocked)).toContain(
      "Read limit reached: at most 60 read-tool calls per user every 60 seconds"
    );
    expect(errorText(blocked)).toContain("Try again in 60 seconds");

    // Read exhaustion does not consume the separate write budget.
    const writeStillAllowed = await toolCall(env, "clear_draft", {});
    expect(writeStillAllowed.isError).toBeFalsy();

    // A different user resolves to a different UserState Durable Object name
    // (index.ts uses tenantObjectName for getByName) and so has their own read
    // budget. The first user is still refused on the same Worker and env.
    const otherContext: MCPAuthContext = {
      ...CONTEXT,
      userId: "user-state-2",
    };
    expect(tenantObjectName(otherContext)).not.toBe(
      tenantObjectName(CONTEXT)
    );
    const otherMemory = createMemoryUserState();
    const otherUser = await toolCallAs(
      env,
      otherContext,
      "view_draft",
      {},
      otherMemory.userState
    );
    expect(otherUser.isError).toBeFalsy();
    const stillBlocked = await toolCall(env, "open_order_form", {});
    expect(stillBlocked.isError).toBe(true);
    expect(errorText(stillBlocked)).toContain("Read limit reached");

    // The window slides: after 60 seconds the first user can read again.
    env.advance(READ_RATE_WINDOW_MS);
    const allowedAgain = await toolCall(env, "view_draft", {});
    expect(allowedAgain.isError).toBeFalsy();
  });

  it("fails closed for read tools when the Worker has no UserState collaborator", async () => {
    const handler = buildMcpHandler(
      CONTEXT,
      createFakeSalesDb().tenantDb as never,
      stubD1()
    );
    const res = await handler(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Host: "localhost",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "view_draft", arguments: {} },
        }),
      }),
      {} as never,
      {} as never
    );
    const body = parseMcpResponse(await res.text());
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content[0].text).toContain(
      "Read tools are not available right now"
    );
  });
});

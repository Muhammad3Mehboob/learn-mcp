import { describe, expect, it } from "vitest";
import {
  deliverWebhook,
  handleDeliverWebhookMessage,
  sweepPendingOutbox,
  verifyWebhookEndpoint,
} from "../src/event-outbox";
import { installEventsHandlers } from "../src/events-handlers";
import { EVENTS_EXTENSION_ID } from "../src/events";
import { CLIENT_CAPABILITIES_META_KEY } from "@modelcontextprotocol/server";

const SECRET = "whsec_" + btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));

describe("webhook signing/verification", () => {
  it("signature correctness: deliverWebhook signs with HMAC-SHA256 Standard Webhooks headers", async () => {
    let captured: { url: string; headers: Record<string, string>; body: string } | null = null;
    const fetcher: typeof fetch = async (url: any, init: any) => {
      captured = { url: String(url), headers: init.headers, body: init.body };
      return new Response("ok", { status: 200 });
    };

    const msg = {
      version: 1 as const,
      kind: "deliver_webhook" as const,
      orgId: "org-a",
      userId: "user-a",
      requestId: "req-1",
      eventId: "order.created:ord-1",
      eventName: "order.created" as const,
      subscriptionId: "sub-1",
      targetUrl: "https://93.184.216.34/hook",
      payload: { orderId: "ord-1", totalCents: 100 },
      occurredAt: "2026-12-27T00:00:00.000Z",
      sequence: 7,
    };

    const res = await deliverWebhook(fetcher, msg, SECRET);
    expect(res.ok).toBe(true);
    expect(captured).not.toBeNull();
    const h = captured!.headers;
    expect(h["webhook-id"]).toBe("order.created:ord-1");
    expect(h["webhook-timestamp"]).toMatch(/^\d+$/);
    expect(h["webhook-signature"]).toMatch(/^v1,/);

    // Verify the signature the same way a receiver would.
    const toSign = `${h["webhook-id"]}.${h["webhook-timestamp"]}.${captured!.body}`;
    const keyBytes = Uint8Array.from(atob(SECRET.slice("whsec_".length)), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(toSign));
    const expected = "v1," + btoa(String.fromCharCode(...new Uint8Array(sigBuf)));
    expect(h["webhook-signature"]).toBe(expected);
  });

  it("never sends unsigned webhook (missing/invalid secret)", async () => {
    let called = 0;
    const fetcher: typeof fetch = async () => {
      called++;
      return new Response("ok", { status: 200 });
    };
    const msg = {
      version: 1 as const,
      kind: "deliver_webhook" as const,
      orgId: "org-a",
      userId: "user-a",
      requestId: "req-1",
      eventId: "order.created:ord-1",
      eventName: "order.created" as const,
      subscriptionId: "sub-1",
      targetUrl: "https://93.184.216.34/hook",
      payload: { orderId: "ord-1" },
      occurredAt: "2026-12-27T00:00:00.000Z",
      sequence: 1,
    };
    const res = await deliverWebhook(fetcher, msg, undefined);
    expect(res.ok).toBe(false);
    expect(String(res.error)).toMatch(/unsigned|secret/i);
    expect(called).toBe(0);
  });

  it("verification failure returns ok:false (caller must not activate/store)", async () => {
    const fetcher: typeof fetch = async () => new Response("nope", { status: 500 });
    const result = await verifyWebhookEndpoint("https://93.184.216.34/hook", SECRET, fetcher);
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain("500");
  });

  it("verification rejects bad secret before making request", async () => {
    let called = 0;
    const fetcher: typeof fetch = async () => { called++; return new Response("ok", { status: 200 }); };
    const result = await verifyWebhookEndpoint("https://93.184.216.34/hook", "not-a-secret", fetcher);
    expect(result.ok).toBe(false);
    expect(called).toBe(0);
  });

  it("subscribe handler does not store subscription when verification fails", async () => {
    const handlers = new Map<string, Function>();
    const server = {
      server: {
        assertCanSetRequestHandler() {},
        setRequestHandler(name: string, _schema: any, handler: Function) { handlers.set(name, handler); },
        registerCapabilities() {},
      },
    } as any;

    let stored = 0;
    const deps = {
      tenantDb: { forTenant: async () => { stored++; } } as any,
      tenant: { orgId: "org-a", userId: "user-a", role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" } as any,
      userState: {
        addEventSubscription: async () => { stored++; return {}; },
        listEventSubscriptions: async () => [],
        getEventSubscription: async () => null,
        removeEventSubscription: async () => false,
      },
      enforceWriteRateLimit: async () => null,
    };

    installEventsHandlers(server, deps as any);
    const subscribe = handlers.get("events/subscribe");
    expect(subscribe).toBeTypeOf("function");

    // Stub fetch so verification POST fails.
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => new Response("bad", { status: 500 })) as any;
    try {
      await expect(subscribe!({
        name: "order.created",
        delivery: { mode: "webhook", url: "https://93.184.216.34/hook", secret: SECRET },
      }, { mcpReq: { envelope: { [CLIENT_CAPABILITIES_META_KEY]: { extensions: { [EVENTS_EXTENSION_ID]: {} } } } } })).rejects.toThrow(/verification failed/i);
    } finally {
      globalThis.fetch = orig;
    }
    expect(stored).toBe(0);
  });

  it("events/subscribe rejects non-admin (same admin check)", async () => {
    const handlers = new Map<string, Function>();
    const server = { server: { assertCanSetRequestHandler() {}, setRequestHandler(name: string, _s: any, h: Function) { handlers.set(name, h); }, registerCapabilities() {} } } as any;
    let stored = 0;
    installEventsHandlers(server, {
      tenantDb: { forTenant: async () => { stored++; } } as any,
      tenant: { orgId: "org-a", userId: "user-a", role: "member", tier: "shared", databaseBinding: "HYPERDRIVE" } as any,
      userState: { addEventSubscription: async () => { stored++; return {}; }, listEventSubscriptions: async () => [], getEventSubscription: async () => null, removeEventSubscription: async () => false },
      enforceWriteRateLimit: async () => null,
    } as any);
    const subscribe = handlers.get("events/subscribe")!;
    await expect(subscribe({ name: "order.created", delivery: { mode: "poll" } }, { mcpReq: { envelope: { [CLIENT_CAPABILITIES_META_KEY]: { extensions: { [EVENTS_EXTENSION_ID]: {} } } } } })).rejects.toThrow(/admin/i);
    expect(stored).toBe(0);
  });
});

describe("sweepPendingOutbox", () => {
  it("republishes pending outbox rows and retries stuck pending webhook deliveries", async () => {
    const sent: any[] = [];
    const fakeDb = {
      prepare: (_sql: string) => ({
        all: async () => ({
          results: [{ org_id: "org-a", tier: "shared", database_binding: "HYPERDRIVE" }],
        }),
      }),
    } as unknown as D1Database;

    const fakeTenantDb = {
      forTenant: async (_t: any, fn: any) => {
        const tx = {
          query: async (sql: string) => {
            if (sql.includes("from event_outbox") && sql.includes("status = 'pending'")) {
              return { rows: [{ event_id: "order.created:ord-1", event_name: "order.created" }] };
            }
            if (sql.includes("from event_deliveries")) {
              return { rows: [{ event_id: "order.created:ord-1", subscription_id: "sub-1", user_id: "user-a", event_name: "order.created", payload: { orderId: "ord-1" }, occurred_at: "2026-12-27T00:00:00.000Z", sequence: 3, target_url: "https://93.184.216.34/hook" }] };
            }
            return { rows: [] };
          },
        };
        return fn(tx);
      },
    };

    const result = await sweepPendingOutbox({
      db: fakeDb,
      eventsQueue: { send: async (m: any) => { sent.push(m); } },
      openTenantDb: async () => ({ tenantDb: fakeTenantDb as any, close: async () => {} }),
    });

    expect(result.tenants).toBe(1);
    expect(sent.length).toBe(2);
    expect(sent[0].kind).toBe("publish_outbox");
    expect(sent[0].orgId).toBe("org-a");
    expect(sent[0].eventId).toBe("order.created:ord-1");
    expect(sent[1].kind).toBe("deliver_webhook");
    expect(sent[1].subscriptionId).toBe("sub-1");
    expect(sent[1].targetUrl).toBe("https://93.184.216.34/hook");
    expect(sent[1].orgId).toBe("org-a");
  });
});

describe("delivery isolation / membership re-check", () => {
  it("does not deliver when membership is removed (resolveBackgroundTenant fails)", async () => {
    let fetched = 0;
    const fetcher: typeof fetch = async () => { fetched++; return new Response("ok", { status: 200 }); };

    // D1 stub: no active membership row (removed), but tenant routing exists.
    const db = {
      prepare: (sql: string) => ({
        bind: (..._args: any[]) => ({
          first: async () => {
            if (sql.includes("FROM member")) return null;
            if (sql.includes("FROM tenants")) return { tier: "shared", database_binding: "HYPERDRIVE" };
            return null;
          },
        }),
      }),
    } as unknown as D1Database;

    const result = await handleDeliverWebhookMessage(
      {
        version: 1,
        kind: "deliver_webhook",
        orgId: "org-a",
        userId: "user-removed",
        requestId: "req-1",
        eventId: "order.created:ord-1",
        eventName: "order.created",
        subscriptionId: "sub-1",
        targetUrl: "https://93.184.216.34/hook",
        payload: { orderId: "ord-1" },
        occurredAt: "2026-12-27T00:00:00.000Z",
        sequence: 1,
      },
      {
        db,
        getUserSubscription: async () => ({ subscriptionId: "sub-1", orgId: "org-a", userId: "user-removed", eventName: "order.created", mode: "webhook", targetUrl: "https://93.184.216.34/hook", webhookSecret: SECRET, active: true, createdAt: "2026-01-01T00:00:00.000Z" }),
        openTenantDb: async () => { throw new Error("should not open tenant db when membership missing"); },
        fetcher,
        webhookSecret: undefined,
      }
    );

    expect(result).toBe("ack");
    expect(fetched).toBe(0);
  });

  it("does not deliver when subscription belongs to another company (tenant isolation)", async () => {
    let fetched = 0;
    const fetcher: typeof fetch = async () => { fetched++; return new Response("ok", { status: 200 }); };

    const db = {
      prepare: (sql: string) => ({
        bind: (..._args: any[]) => ({
          first: async () => {
            if (sql.includes("FROM member")) return { role: "member" };
            if (sql.includes("FROM tenants")) return { tier: "shared", database_binding: "HYPERDRIVE" };
            return null;
          },
        }),
      }),
    } as unknown as D1Database;

    const outboxRow = {
      event_id: "order.created:ord-1",
      event_name: "order.created",
      payload: { orderId: "ord-1" },
      occurred_at: "2026-12-27T00:00:00.000Z",
      sequence: 1,
    };
    const tenantDb = {
      forTenant: async (_t: any, fn: any) => fn({
        query: async (sql: string) => {
          if (sql.includes("from event_outbox")) return { rows: [outboxRow] };
          // recordDelivery insert/update
          return { rows: [] };
        },
      }),
    };

    const result = await handleDeliverWebhookMessage(
      {
        version: 1,
        kind: "deliver_webhook",
        orgId: "org-a",
        userId: "user-a",
        requestId: "req-1",
        eventId: "order.created:ord-1",
        eventName: "order.created",
        subscriptionId: "sub-1",
        targetUrl: "https://93.184.216.34/hook",
        payload: { orderId: "ord-1" },
        occurredAt: "2026-12-27T00:00:00.000Z",
        sequence: 1,
      },
      {
        db,
        getUserSubscription: async () => ({ subscriptionId: "sub-1", orgId: "org-B", userId: "user-a", eventName: "order.created", mode: "webhook", targetUrl: "https://93.184.216.34/hook", webhookSecret: SECRET, active: true, createdAt: "2026-01-01T00:00:00.000Z" }),
        openTenantDb: async () => ({ tenantDb: tenantDb as any, close: async () => {} }),
        fetcher,
        webhookSecret: undefined,
      }
    );

    expect(result).toBe("ack");
    expect(fetched).toBe(0);
  });

  it("does not deliver when recipient was demoted to member (admin re-check)", async () => {
    let fetched = 0;
    const fetcher: typeof fetch = async () => { fetched++; return new Response("ok", { status: 200 }); };
    const db = {
      prepare: (sql: string) => ({
        bind: (..._args: any[]) => ({
          first: async () => {
            if (sql.includes("FROM member")) return { role: "member" }; // demoted, still a member
            if (sql.includes("FROM tenants")) return { tier: "shared", database_binding: "HYPERDRIVE" };
            return null;
          },
        }),
      }),
    } as unknown as D1Database;
    const outboxRow = { event_id: "order.created:ord-1", event_name: "order.created", payload: { orderId: "ord-1" }, occurred_at: "2026-12-27T00:00:00.000Z", sequence: 1 };
    const tenantDb = { forTenant: async (_t: any, fn: any) => fn({ query: async () => ({ rows: [outboxRow] }) }) };
    const result = await handleDeliverWebhookMessage(
      { version: 1, kind: "deliver_webhook", orgId: "org-a", userId: "user-a", requestId: "req-1", eventId: "order.created:ord-1", eventName: "order.created", subscriptionId: "sub-1", targetUrl: "https://93.184.216.34/hook", payload: { orderId: "ord-1" }, occurredAt: "2026-12-27T00:00:00.000Z", sequence: 1 },
      { db, getUserSubscription: async () => ({ subscriptionId: "sub-1", orgId: "org-a", userId: "user-a", eventName: "order.created", mode: "webhook", targetUrl: "https://93.184.216.34/hook", webhookSecret: SECRET, active: true, createdAt: "2026-01-01T00:00:00.000Z" }), openTenantDb: async () => ({ tenantDb: tenantDb as any, close: async () => {} }), fetcher, webhookSecret: undefined }
    );
    expect(result).toBe("ack");
    expect(fetched).toBe(0);
  });
});

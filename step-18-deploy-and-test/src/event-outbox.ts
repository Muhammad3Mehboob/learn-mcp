import { z } from "zod";
import type { TenantContext, TenantDb, TenantEnvelope, TenantTx } from "./tenant";
import { createTenantDbFromClient, resolveBackgroundTenant, isTenantAdminRole } from "./tenant";
import { createTenantDbClient } from "./tenant-router";
import { DEFAULT_COMPANY_SETTINGS } from "./settings";
import { SafeToolError } from "./safety";
import { withSpan } from "./observability";
import {
  eventsQueueKindForMode,
  parseDeploymentMode,
  resourceNamesFor,
} from "./deployment";
import {
  ORDER_CREATED_EVENT,
  SALES_THRESHOLD_REACHED_EVENT,
  OrderCreatedPayloadSchema,
  SalesThresholdReachedPayloadSchema,
  orderCreatedEventId,
  salesThresholdReachedEventId,
  type OrderCreatedPayload,
  type SalesThresholdReachedPayload,
  type StockroomEventName,
} from "./events";

// ============================================================================
// Step 18: transactional outbox, queue publication and delivery
// ============================================================================
//
// The outbox row is written in the SAME database transaction as the business
// change (the order insert). The queue message is sent only after the
// transaction commits. That gives the transactional outbox guarantee:
//
//   - order committed  => outbox row committed  => event will be published
//   - order rolled back => outbox row rolled back => no event is published
//   - publish fails after commit => outbox row is still pending; a retry/sweep
//     can publish it (the queue message is idempotent by event_id)
//
// event_id is deterministic per upstream change so duplicates are harmless.
// The outbox table has a unique (org_id, event_id) constraint and the insert
// uses ON CONFLICT DO NOTHING.
//
// The tenant envelope (orgId, userId, requestId) is carried on every outbox
// row and every queue message. Consumers re-check current membership/role in
// D1 before acting and never trust the envelope's role.

// Production names are kept as exported defaults for callers and tests.
// Runtime dispatch derives the expected names from DEPLOYMENT_ENV so staging
// and production never consume each other's batches.
export const EVENTS_QUEUE = resourceNamesFor("production").queues.events;
export const EVENTS_DLQ = resourceNamesFor("production").queues.eventsDlq;
export const EVENT_MAX_ATTEMPTS = 5;
export const WEBHOOK_TIMEOUT_MS = 5000;

export interface OutboxEventRecord {
  orgId: string;
  eventId: string;
  eventName: StockroomEventName;
}

export interface EventQueueMessage extends TenantEnvelope {
  version: 1;
  kind: "publish_outbox";
  eventId: string;
  eventName: StockroomEventName;
}

export interface EventDeliveryMessage extends TenantEnvelope {
  version: 1;
  kind: "deliver_webhook";
  eventId: string;
  eventName: StockroomEventName;
  subscriptionId: string;
  targetUrl: string;
  // The payload is included so delivery does not need to re-read the outbox
  // row after authority is confirmed. It is still tenant-scoped data.
  payload: Record<string, unknown>;
  occurredAt: string;
  sequence: number;
}

export type EventQueueBody = EventQueueMessage | EventDeliveryMessage;

export interface EventQueueProducer {
  send(message: unknown): Promise<unknown>;
  sendBatch?(messages: Iterable<{ body: unknown }>): Promise<unknown>;
}

export interface EventQueueMessageLike {
  readonly id?: string;
  readonly body: unknown;
  readonly attempts?: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface EventQueueBatchLike {
  readonly queue: string;
  readonly messages: readonly EventQueueMessageLike[];
}

export interface EventTenantDbHandle {
  tenantDb: TenantDb;
  close: () => Promise<void>;
}

export interface EventWorkerDeps {
  db: D1Database;
  openTenantDb: (tenant: TenantContext) => Promise<EventTenantDbHandle>;
  // Per-user UserState DO lookup (source of truth). The consumer re-checks
  // the subscription in the user's DO before delivery.
  getUserSubscription: (orgId: string, userId: string, subscriptionId: string) => Promise<CompanySubscription | null>;
  // Queue for per-subscription delivery messages (plan: one message per delivery).
  eventsQueue?: EventQueueProducer;
  // Optional fetch for webhook delivery (injectable for tests).
  fetcher?: typeof fetch;
  // Used to sign webhooks when a secret exists. Optional.
  webhookSecret?: string;
}

export interface CompanySubscription {
  subscriptionId: string;
  orgId: string;
  userId: string;
  eventName: StockroomEventName;
  mode: "poll" | "webhook";
  // For webhook mode.
  targetUrl?: string;
  // Per-subscription Standard Webhooks secret (whsec_...). Required for webhook mode.
  webhookSecret?: string;
  // False means the subscription is inactive/revoked at the source of truth.
  active?: boolean;
  // Optional filters.
  minTotalCents?: number;
  month?: string;
}

type OutboxRow = {
  org_id: string;
  event_id: string;
  event_name: string;
  sequence: number;
  occurred_at: string;
  payload: unknown;
  tenant_envelope: unknown;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function normalizeCustomerName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length <= 200) return trimmed;
  return trimmed.slice(0, 200);
}

function monthFromDateString(date: string): string {
  // date is YYYY-MM-DD
  return date.slice(0, 7);
}

async function lockCompanyCounter(tx: TenantTx, orgId: string): Promise<number> {
  // Ensure row exists, then lock it for the rest of the transaction.
  // We do NOT increment here; we increment only when an outbox row is actually
  // inserted (no conflict). This satisfies "counter not incremented on conflict".
  await tx.query(
    `insert into company_event_counters (org_id, next_sequence)
     values ($1, 1)
     on conflict (org_id) do nothing`,
    [orgId]
  );
  const res = await tx.query(
    `select next_sequence as seq
     from company_event_counters
     where org_id = $1
     for update`,
    [orgId]
  );
  const row = res.rows[0] as { seq?: number | string } | undefined;
  return Number(row?.seq ?? 1);
}

async function advanceCompanyCounter(tx: TenantTx, orgId: string, usedSeq: number): Promise<void> {
  await tx.query(
    `update company_event_counters
     set next_sequence = greatest(next_sequence, $2::bigint + 1), updated_at = now()
     where org_id = $1`,
    [orgId, usedSeq]
  );
}

async function insertOutboxRow(
  tx: TenantTx,
  args: {
    orgId: string;
    eventId: string;
    eventName: StockroomEventName;
    sequence: number;
    payload: Record<string, unknown>;
    envelope: TenantEnvelope;
  }
): Promise<boolean> {
  const res = await tx.query(
    `insert into event_outbox
       (org_id, event_id, event_name, sequence, payload, tenant_envelope, status)
     values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, 'pending')
     on conflict (org_id, event_id) do nothing
     returning event_id`,
    [
      args.orgId,
      args.eventId,
      args.eventName,
      args.sequence,
      JSON.stringify(args.payload),
      JSON.stringify(args.envelope),
    ]
  );
  return res.rows.length > 0;
}

async function loadCompanySettingsInTx(
  tx: TenantTx,
  orgId: string
): Promise<{ currency: string; sales_threshold_cents: number }> {
  const res = await tx.query(
    `select currency, fiscal_year_start_month, sales_threshold_cents
     from public.company_settings
     where org_id = $1`,
    [orgId]
  );
  const row = res.rows[0] as Record<string, unknown> | undefined;
  if (!row) return { ...DEFAULT_COMPANY_SETTINGS };
  // Parse defensively; fall back to defaults on bad stored data.
  const currency = typeof row.currency === "string" ? row.currency : DEFAULT_COMPANY_SETTINGS.currency;
  const threshold = Number(row.sales_threshold_cents);
  return {
    currency: /^[A-Z]{3}$/.test(currency) ? currency : DEFAULT_COMPANY_SETTINGS.currency,
    sales_threshold_cents:
      Number.isInteger(threshold) && threshold >= 0
        ? threshold
        : DEFAULT_COMPANY_SETTINGS.sales_threshold_cents,
  };
}

async function monthTotalCents(
  tx: TenantTx,
  orgId: string,
  month: string
): Promise<number> {
  // Month-to-date total for the given YYYY-MM month. Uses order_date (date).
  const res = await tx.query(
    `select coalesce(sum(oi.quantity * oi.unit_price_cents), 0) as total_cents
     from orders o
     join order_items oi on oi.org_id = o.org_id and oi.order_id = o.order_id
     where o.org_id = $1
       and to_char(o.order_date, 'YYYY-MM') = $2`,
    [orgId, month]
  );
  const row = res.rows[0] as { total_cents?: number | string } | undefined;
  return Number(row?.total_cents ?? 0);
}

/**
 * Emit order.created and, if the company's sales threshold is crossed for the
 * order's month, sales.threshold_reached. Both outbox rows are written in the
 * same transaction as the order insert (the caller owns the transaction).
 *
 * A duplicate order.created (same orderId) is ignored via the outbox unique
 * constraint and does NOT increment the sequence. The threshold event is
 * emitted at most once per company per month via company_event_thresholds.
 */
export async function emitOrderCreatedEvents(
  tx: TenantTx,
  tenant: TenantContext,
  envelope: TenantEnvelope,
  order: {
    order_id: string;
    order_date: string;
    customer_name: string;
    total_cents: number;
    item_count: number;
  },
  outbox: OutboxEventRecord[]
): Promise<void> {
  // Lock the per-company counter row first. This serializes threshold checks
  // for the company and gives us a stable sequence for any inserted outbox row.
  // The lock is held until the surrounding transaction commits/rolls back.
  // The counter is advanced only when an outbox row is actually inserted.
  let seq = await lockCompanyCounter(tx, tenant.orgId);

  const settings = await loadCompanySettingsInTx(tx, tenant.orgId);

  const orderPayload: OrderCreatedPayload = OrderCreatedPayloadSchema.parse({
    orderId: order.order_id,
    customerName: normalizeCustomerName(order.customer_name),
    totalCents: order.total_cents,
    itemCount: order.item_count,
    currency: settings.currency,
  });

  const orderEventId = orderCreatedEventId(order.order_id);
  const insertedOrder = await insertOutboxRow(tx, {
    orgId: tenant.orgId,
    eventId: orderEventId,
    eventName: ORDER_CREATED_EVENT,
    sequence: seq,
    payload: orderPayload as unknown as Record<string, unknown>,
    envelope,
  });
  if (insertedOrder) {
    outbox.push({ orgId: tenant.orgId, eventId: orderEventId, eventName: ORDER_CREATED_EVENT });
    await advanceCompanyCounter(tx, tenant.orgId, seq);
    seq = seq + 1;
  }
  // On conflict (duplicate event_id), do not increment counter and do not publish.

  // Threshold check: only when a positive threshold is configured.
  if (settings.sales_threshold_cents > 0) {
    const month = monthFromDateString(order.order_date);
    const total = await monthTotalCents(tx, tenant.orgId, month);
    if (total >= settings.sales_threshold_cents) {
      const thresholdEventId = salesThresholdReachedEventId(tenant.orgId, month);
      // Record the threshold emission atomically. The unique (org_id,event_name,period_key)
      // means only the first crossing transaction wins.
      const thresholdRes = await tx.query(
        `insert into company_event_thresholds
           (org_id, event_name, period_key, threshold_cents, total_cents, event_id)
         values ($1, $2, $3, $4, $5, $6)
         on conflict (org_id, event_name, period_key) do nothing
         returning event_id`,
        [
          tenant.orgId,
          SALES_THRESHOLD_REACHED_EVENT,
          month,
          settings.sales_threshold_cents,
          total,
          thresholdEventId,
        ]
      );
      if (thresholdRes.rows.length > 0) {
        const thresholdPayload: SalesThresholdReachedPayload =
          SalesThresholdReachedPayloadSchema.parse({
            month,
            totalCents: total,
            thresholdCents: settings.sales_threshold_cents,
            currency: settings.currency,
          });
        const insertedThreshold = await insertOutboxRow(tx, {
          orgId: tenant.orgId,
          eventId: thresholdEventId,
          eventName: SALES_THRESHOLD_REACHED_EVENT,
          sequence: seq,
          payload: thresholdPayload as unknown as Record<string, unknown>,
          envelope,
        });
        if (insertedThreshold) {
          outbox.push({
            orgId: tenant.orgId,
            eventId: thresholdEventId,
            eventName: SALES_THRESHOLD_REACHED_EVENT,
          });
          await advanceCompanyCounter(tx, tenant.orgId, seq);
        }
      }
    }
  }
}

/**
 * Enqueue publish messages for outbox rows that were inserted by this request.
 * Call this AFTER the transaction commits. If sending fails, the outbox rows
 * remain pending (status=pending) and can be published by a later retry/sweep.
 */
export async function publishOutboxEvents(
  queue: EventQueueProducer,
  envelope: TenantEnvelope,
  events: OutboxEventRecord[]
): Promise<void> {
  for (const event of events) {
    const message: EventQueueMessage = {
      version: 1,
      kind: "publish_outbox",
      orgId: envelope.orgId,
      userId: envelope.userId,
      requestId: envelope.requestId,
      eventId: event.eventId,
      eventName: event.eventName,
    };
    await withSpan("queue.send", { queue: "events", kind: message.kind, event: event.eventName }, () =>
      queue.send(message)
    );
  }
}

function logEvent(fields: Record<string, unknown>): void {
  try {
    console.error(JSON.stringify({ time: new Date().toISOString(), ...fields }));
  } catch {
    // Logging must never change delivery.
  }
}

// ----------------------------------------------------------------------------
// Webhook URL validation (server-side)
// ----------------------------------------------------------------------------
// The server checks each webhook URL itself. It does not rely on the platform
// to block internal addresses. Rules:
// - https only
// - no localhost / loopback / private / link-local / metadata IP literals
// - no userinfo
// - no redirects followed (caller uses fetch redirect:"error")
// DNS rebinding is a known limitation of fetch-based delivery in Workers;
// platform egress controls are defense in depth, not the primary check.

function isBlockedHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().trim().replace(/\.$/, "");
  if (!lower) return true;
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal")
  ) {
    return true;
  }
  // IP literals (v4/v6)
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(lower)) {
    return isBlockedIpv4(lower);
  }
  if (lower.startsWith("[") || lower.includes(":")) {
    // IPv6 literal (URL.hostname keeps brackets off sometimes; be conservative)
    const bare = lower.replace(/^\[/, "").replace(/\]$/, "");
    return isBlockedIpv6(bare);
  }
  return false;
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a === 198 && b === 51 && parts[2] === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && parts[2] === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast/reserved
  if (a === 255) return true;
  return false;
}

function isBlockedIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === "::" || lower === "::1") return true; // unspecified/loopback
  if (lower.startsWith("fe80:")) return true; // link-local
  if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // ULA fc00::/7
  if (lower.startsWith("ff")) return true; // multicast
  // IPv4-mapped ::ffff:x.x.x.x
  const v4Mapped = lower.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4Mapped) return isBlockedIpv4(v4Mapped[1]!);
  return false;
}

export function validateWebhookUrl(raw: string): { ok: true; url: URL } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "Webhook URL is not a valid URL." };
  }
  if (url.protocol !== "https:") {
    return { ok: false, reason: "Webhook URL must use https." };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "Webhook URL must not include userinfo." };
  }
  if (isBlockedHostname(url.hostname)) {
    return { ok: false, reason: "Webhook URL host is not allowed." };
  }
  return { ok: true, url };
}

// Resolve hostname via DNS-over-HTTPS and reject private/local answers.
// Fail closed: if we cannot prove the hostname resolves only to public
// addresses, the webhook is rejected. This is defense in depth (Workers fetch
// also has platform protections, and we do not follow redirects). DNS rebinding
// remains a residual risk because we cannot pin the resolved address in fetch().
export async function validateWebhookUrlForDelivery(
  raw: string,
  fetcher: typeof fetch = fetch
): Promise<{ ok: true; url: URL } | { ok: false; reason: string }> {
  const base = validateWebhookUrl(raw);
  if (!base.ok) return base;
  const hostname = base.url.hostname.toLowerCase();
  // IP literals are already checked by validateWebhookUrl().
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(":")) {
    return base;
  }

  const lookup = async (
    type: "A" | "AAAA"
  ): Promise<{ ok: true; answers: string[] } | { ok: false; reason: string }> => {
    try {
      const res = await fetcher(
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`,
        { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(2000) }
      );
      if (!res.ok) {
        return { ok: false, reason: "Webhook hostname could not be verified (DNS lookup failed)." };
      }
      const data = (await res.json()) as { Answer?: Array<{ type?: number; data?: string }> };
      const recordType = type === "A" ? 1 : 28;
      const answers = (data.Answer ?? [])
        .filter((a) => a.type === recordType && typeof a.data === "string")
        .map((a) => a.data as string);
      return { ok: true, answers };
    } catch {
      return { ok: false, reason: "Webhook hostname could not be verified (DNS lookup failed)." };
    }
  };

  const a = await lookup("A");
  if (!a.ok) return a;
  for (const answer of a.answers) {
    if (isBlockedIpv4(answer)) {
      return { ok: false, reason: "Webhook URL resolves to a private or local address." };
    }
  }

  const aaaa = await lookup("AAAA");
  if (!aaaa.ok) return aaaa;
  for (const answer of aaaa.answers) {
    if (isBlockedIpv6(answer)) {
      return { ok: false, reason: "Webhook URL resolves to a private or local address." };
    }
  }

  if (a.answers.length === 0 && aaaa.answers.length === 0) {
    return { ok: false, reason: "Webhook hostname did not resolve to a public address." };
  }

  return base;
}

// ----------------------------------------------------------------------------
// Delivery
// ----------------------------------------------------------------------------

export function subscriptionMatchesEvent(
  sub: CompanySubscription,
  eventName: StockroomEventName,
  payload: Record<string, unknown>
): boolean {
  if (sub.eventName !== eventName) return false;
  if (eventName === ORDER_CREATED_EVENT) {
    if (typeof sub.minTotalCents === "number") {
      const total = Number(payload.totalCents);
      if (!Number.isFinite(total) || total < sub.minTotalCents) return false;
    }
    return true;
  }
  if (eventName === SALES_THRESHOLD_REACHED_EVENT) {
    if (typeof sub.month === "string") {
      if (payload.month !== sub.month) return false;
    }
    return true;
  }
  return false;
}

async function loadOutboxRow(
  tenantDb: TenantDb,
  tenant: TenantContext,
  eventId: string
): Promise<OutboxRow | null> {
  return tenantDb.forTenant(tenant, async (tx) => {
    const res = await tx.query(
      `select org_id, event_id, event_name, sequence, occurred_at, payload, tenant_envelope
       from event_outbox
       where org_id = $1 and event_id = $2`,
      [tenant.orgId, eventId]
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      org_id: String(row.org_id),
      event_id: String(row.event_id),
      event_name: String(row.event_name),
      sequence: Number(row.sequence),
      occurred_at: new Date(String(row.occurred_at)).toISOString(),
      payload: row.payload,
      tenant_envelope: row.tenant_envelope,
    };
  });
}

async function markOutboxPublished(
  tenantDb: TenantDb,
  tenant: TenantContext,
  eventId: string
): Promise<void> {
  await tenantDb.forTenant(tenant, async (tx) => {
    await tx.query(
      `update event_outbox
       set status = 'published', published_at = now()
       where org_id = $1 and event_id = $2 and status = 'pending'`,
      [tenant.orgId, eventId]
    );
  }).catch(() => {
    // Best-effort marker; delivery is tracked separately.
  });
}

async function recordDelivery(
  tenantDb: TenantDb,
  tenant: TenantContext,
  args: {
    eventId: string;
    eventName: string;
    subscriptionId: string;
    userId: string;
    mode: "poll" | "webhook";
    status: "pending" | "delivered" | "failed";
    lastError?: string | null;
  }
): Promise<void> {
  await tenantDb.forTenant(tenant, async (tx) => {
    await tx.query(
      `insert into event_deliveries
         (org_id, event_id, subscription_id, event_name, user_id, mode, status, attempts, last_error, delivered_at, updated_at)
       values ($1,$2,$3,$4,$5,$6,$7,1,$8, case when $7 = 'delivered' then now() else null end, now())
       on conflict (org_id, event_id, subscription_id) do update
         set status = excluded.status,
             attempts = event_deliveries.attempts + 1,
             last_error = excluded.last_error,
             delivered_at = case when excluded.status = 'delivered' then now() else event_deliveries.delivered_at end,
             updated_at = now()`,
      [
        tenant.orgId,
        args.eventId,
        args.subscriptionId,
        args.eventName,
        args.userId,
        args.mode,
        args.status,
        args.lastError ?? null,
      ]
    );
  });
}

function isDeliverableEventName(name: string): name is StockroomEventName {
  return name === ORDER_CREATED_EVENT || name === SALES_THRESHOLD_REACHED_EVENT;
}

export function parseWhsecSecret(secret: string): Uint8Array | null {
  if (!secret.startsWith("whsec_")) return null;
  const b64 = secret.slice("whsec_".length);
  try {
    // Standard Webhooks secrets are base64.
    const bin = atob(b64);
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

export function isValidWhsecSecret(secret: string): boolean {
  const bytes = parseWhsecSecret(secret);
  return !!bytes && bytes.length >= 16;
}

export async function signStandardWebhook(secret: string, msgId: string, timestamp: string, body: string): Promise<string | null> {
  const keyBytes = parseWhsecSecret(secret);
  if (!keyBytes) return null;
  const toSign = `${msgId}.${timestamp}.${body}`;
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(toSign));
  const sig = btoa(String.fromCharCode(...new Uint8Array(sigBuf)));
  return `v1,${sig}`;
}

export async function verifyWebhookEndpoint(
  targetUrl: string,
  secret: string,
  fetcher: typeof fetch = fetch
): Promise<{ ok: boolean; error?: string }> {
  const checked = await validateWebhookUrlForDelivery(targetUrl, fetcher);
  if (!checked.ok) return { ok: false, error: checked.reason };
  if (!isValidWhsecSecret(secret)) return { ok: false, error: "Webhook secret must be a valid whsec_ secret." };
  const body = JSON.stringify({
    type: "webhook.verify",
    timestamp: new Date().toISOString(),
    data: { ok: true },
  });
  const msgId = `msg_${crypto.randomUUID()}`;
  const ts = Math.floor(Date.now() / 1000).toString();
  const signature = await signStandardWebhook(secret, msgId, ts, body);
  if (!signature) return { ok: false, error: "Could not sign webhook verification." };
  try {
    const res = await fetcher(checked.url.toString(), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "stockroom-events/1.0",
        "webhook-id": msgId,
        "webhook-timestamp": ts,
        "webhook-signature": signature,
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    if (res.status >= 200 && res.status < 300) return { ok: true };
    return { ok: false, error: `Webhook verification returned HTTP ${res.status}.` };
  } catch {
    // Never echo raw network errors: they can contain internal host details.
    return { ok: false, error: "Webhook verification request failed." };
  }
}

function parseEnvelope(value: unknown): TenantEnvelope | null {
  const rec = asRecord(value);
  if (!rec) return null;
  const orgId = rec.orgId;
  const userId = rec.userId;
  const requestId = rec.requestId;
  if (typeof orgId !== "string" || typeof userId !== "string" || typeof requestId !== "string") return null;
  return { orgId, userId, requestId };
}

export async function deliverWebhook(
  fetcher: typeof fetch,
  msg: EventDeliveryMessage,
  webhookSecret: string | undefined
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const checked = await validateWebhookUrlForDelivery(msg.targetUrl, fetcher);
  if (!checked.ok) {
    return { ok: false, error: checked.reason };
  }
  if (!webhookSecret || !isValidWhsecSecret(webhookSecret)) {
    return { ok: false, error: "Webhook secret is missing or invalid; refusing to send unsigned webhook." };
  }
  const body = JSON.stringify({
    eventId: msg.eventId,
    name: msg.eventName,
    timestamp: msg.occurredAt,
    data: msg.payload,
    cursor: String(msg.sequence),
  });
  const msgId = msg.eventId;
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = await signStandardWebhook(webhookSecret, msgId, timestamp, body);
  if (!signature) {
    return { ok: false, error: "Could not sign webhook; refusing to send unsigned webhook." };
  }
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": "stockroom-events/1.0",
    "webhook-id": msgId,
    "webhook-timestamp": timestamp,
    "webhook-signature": signature,
  };

  try {
    const res = await fetcher(checked.url.toString(), {
      method: "POST",
      headers,
      body,
      redirect: "error", // do not follow redirects
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    if (res.status >= 200 && res.status < 300) {
      return { ok: true, status: res.status };
    }
    // 410/413 are treated as non-retryable terminal failures by caller.
    return { ok: false, status: res.status, error: `Webhook returned HTTP ${res.status}.` };
  } catch {
    // Never echo raw network errors into stored delivery state or tool output.
    return { ok: false, error: "Webhook delivery request failed." };
  }
}

export async function handlePublishOutboxMessage(
  msg: EventQueueMessage,
  deps: EventWorkerDeps
): Promise<"ack" | "retry"> {
  // Re-check the envelope's tenant is still routable; delivery is scoped by orgId.
  const routing = await resolveBackgroundTenant({ orgId: msg.orgId, userId: msg.userId }, deps.db);
  if (!routing.ok) {
    // If tenant routing is broken (retryable), retry. If envelope invalid, ack.
    if (routing.retryable) return "retry";
    logEvent({ event: "event_publish_invalid_tenant", orgId: msg.orgId, eventId: msg.eventId });
    return "ack";
  }
  const tenant = routing.context;
  // We still publish/deliver to the company; the original user may have been removed.
  // (Delivery targets are company subscribers; membership is checked per subscriber below.)
  void tenant;

  const opened = await deps.openTenantDb({ ...routing.context, userId: msg.userId });
  try {
    const outbox = await loadOutboxRow(opened.tenantDb, routing.context, msg.eventId);
    if (!outbox) {
      return "ack"; // nothing to do
    }
    if (!isDeliverableEventName(outbox.event_name)) {
      return "ack";
    }
    const eventName = outbox.event_name;
    const payload = asRecord(outbox.payload) ?? {};
    // Fan-out index in Neon (company-scoped). Source of truth is each user's
    // UserState DO; we re-check the DO before delivery.
    const candidates = await opened.tenantDb.forTenant(routing.context, async (tx) => {
      const res = await tx.query(
        `select subscription_id, user_id, mode, target_url, min_total_cents, month
         from event_subscriber_index
         where org_id = $1 and event_name = $2`,
        [outbox.org_id, eventName]
      );
      return res.rows.map((row) => {
        const r = row as Record<string, unknown>;
        return {
          subscriptionId: String(r.subscription_id),
          orgId: outbox.org_id,
          userId: String(r.user_id),
          eventName,
          mode: (String(r.mode) === "webhook" ? "webhook" : "poll") as "poll" | "webhook",
          targetUrl: r.target_url == null ? undefined : String(r.target_url),
          minTotalCents: r.min_total_cents == null ? undefined : Number(r.min_total_cents),
          month: r.month == null ? undefined : String(r.month),
        } as CompanySubscription;
      });
    });

    for (const candidate of candidates) {
      // Re-check source of truth in the subscriber's UserState DO.
      const sub = await deps.getUserSubscription(outbox.org_id, candidate.userId, candidate.subscriptionId);
      if (!sub) continue;
      if (sub.orgId !== outbox.org_id || sub.userId !== candidate.userId) continue;
      if (sub.active === false) continue;
      if (sub.mode === "webhook" && !sub.webhookSecret) continue; // never unsigned
      if (!subscriptionMatchesEvent(sub, eventName, payload)) continue;
      // Re-check subscriber's current membership in same company before delivering.
      const subAuth = await resolveBackgroundTenant({ orgId: outbox.org_id, userId: sub.userId }, deps.db);
      if (!subAuth.ok) {
        // If retryable routing error, retry whole publish later.
        if (subAuth.retryable) return "retry";
        // User no longer a member -> skip delivery.
        await recordDelivery(opened.tenantDb, routing.context, {
          eventId: outbox.event_id,
          eventName: outbox.event_name,
          subscriptionId: sub.subscriptionId,
          userId: sub.userId,
          mode: sub.mode,
          status: "failed",
          lastError: subAuth.reason,
        });
        continue;
      }
      if (subAuth.context.orgId !== outbox.org_id) {
        continue; // never cross-company
      }
      // Delivery is admin-only: re-check current role (demotion/removal takes effect).
      if (!isTenantAdminRole(subAuth.context.role)) {
        await recordDelivery(opened.tenantDb, routing.context, {
          eventId: outbox.event_id,
          eventName: outbox.event_name,
          subscriptionId: sub.subscriptionId,
          userId: sub.userId,
          mode: sub.mode,
          status: "failed",
          lastError: "Recipient is no longer an admin.",
        });
        continue;
      }

      if (sub.mode === "webhook") {
        if (!sub.targetUrl) {
          await recordDelivery(opened.tenantDb, routing.context, {
            eventId: outbox.event_id,
            eventName: outbox.event_name,
            subscriptionId: sub.subscriptionId,
            userId: sub.userId,
            mode: "webhook",
            status: "failed",
            lastError: "Missing webhook URL.",
          });
          continue;
        }
        const deliveryMsg: EventDeliveryMessage = {
          version: 1,
          kind: "deliver_webhook",
          orgId: outbox.org_id,
          userId: sub.userId,
          requestId: msg.requestId,
          eventId: outbox.event_id,
          eventName: eventName,
          subscriptionId: sub.subscriptionId,
          targetUrl: sub.targetUrl,
          payload,
          occurredAt: outbox.occurred_at,
          sequence: outbox.sequence,
        };
        if (deps.eventsQueue) {
          // One queue message per delivery subscription (plan).
          await withSpan("queue.send", { queue: "events", kind: "deliver_webhook", event: eventName }, () =>
            deps.eventsQueue!.send(deliveryMsg)
          );
          await recordDelivery(opened.tenantDb, routing.context, {
            eventId: outbox.event_id,
            eventName: outbox.event_name,
            subscriptionId: sub.subscriptionId,
            userId: sub.userId,
            mode: "webhook",
            status: "pending",
            lastError: null,
          });
        } else {
          // Fallback: inline delivery (no queue binding).
          const result = await deliverWebhook(deps.fetcher ?? fetch, deliveryMsg, deps.webhookSecret);
          await recordDelivery(opened.tenantDb, routing.context, {
            eventId: outbox.event_id,
            eventName: outbox.event_name,
            subscriptionId: sub.subscriptionId,
            userId: sub.userId,
            mode: "webhook",
            status: result.ok ? "delivered" : "failed",
            lastError: result.ok ? null : (result.error ?? `HTTP ${result.status ?? "error"}`),
          });
          if (!result.ok && result.status !== 410 && result.status !== 413) {
            return "retry";
          }
        }
      } else {
        // poll: mark as delivered/available for poll (poll reads outbox/deliveries).
        await recordDelivery(opened.tenantDb, routing.context, {
          eventId: outbox.event_id,
          eventName: outbox.event_name,
          subscriptionId: sub.subscriptionId,
          userId: sub.userId,
          mode: "poll",
          status: "delivered",
          lastError: null,
        });
      }
    }

    await markOutboxPublished(opened.tenantDb, routing.context, outbox.event_id);
    return "ack";
  } finally {
    await opened.close();
  }
}

export interface RecentEventRow {
  event_id: string;
  event_name: string;
  occurred_at: string;
  sequence: number;
  payload: Record<string, unknown>;
}

export async function listRecentEvents(
  tenantDb: TenantDb,
  tenant: TenantContext,
  limit: number = 20
): Promise<RecentEventRow[]> {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  return tenantDb.forTenant(tenant, async (tx) => {
    const res = await tx.query(
      `select event_id, event_name, occurred_at, sequence, payload
       from event_outbox
       where org_id = $1
       order by sequence desc
       limit $2`,
      [tenant.orgId, safeLimit]
    );
    return res.rows.map((row) => {
      const r = row as Record<string, unknown>;
      return {
        event_id: String(r.event_id),
        event_name: String(r.event_name),
        occurred_at: new Date(String(r.occurred_at)).toISOString(),
        sequence: Number(r.sequence),
        payload: (asRecord(r.payload) ?? {}) as Record<string, unknown>,
      };
    });
  });
}

export async function handleDeliverWebhookMessage(
  msg: EventDeliveryMessage,
  deps: EventWorkerDeps
): Promise<"ack" | "retry"> {
  // Re-check membership at delivery time (plan). Never trust producer.
  const membership = await resolveBackgroundTenant({ orgId: msg.orgId, userId: msg.userId }, deps.db);
  if (!membership.ok) {
    if (membership.retryable) return "retry";
    // User no longer member / invalid envelope: nothing safe to write.
    return "ack";
  }
  if (membership.context.orgId !== msg.orgId) return "ack";

  const opened = await deps.openTenantDb(membership.context);
  try {
    // Delivery is admin-only: re-check current role (demotion/removal takes effect).
    if (!isTenantAdminRole(membership.context.role)) {
      await recordDelivery(opened.tenantDb, membership.context, {
        eventId: msg.eventId, eventName: msg.eventName, subscriptionId: msg.subscriptionId,
        userId: msg.userId, mode: "webhook", status: "failed", lastError: "Recipient is no longer an admin.",
      });
      return "ack";
    }
    // Re-check source-of-truth subscription in DO.
    const sub = await deps.getUserSubscription(msg.orgId, msg.userId, msg.subscriptionId);
    if (!sub || sub.mode !== "webhook" || sub.orgId !== msg.orgId || sub.userId !== msg.userId || sub.active === false || !sub.webhookSecret) {
      await recordDelivery(opened.tenantDb, membership.context, {
        eventId: msg.eventId, eventName: msg.eventName, subscriptionId: msg.subscriptionId,
        userId: msg.userId, mode: "webhook", status: "failed", lastError: "Subscription not found, inactive, or missing secret.",
      });
      return "ack";
    }

    // Deliver. URL is validated here (https/public/no redirect). Never unsigned.
    const result = await deliverWebhook(deps.fetcher ?? fetch, { ...msg, targetUrl: sub.targetUrl ?? msg.targetUrl }, sub.webhookSecret);
    const terminal = result.ok || result.status === 410 || result.status === 413;
    await recordDelivery(opened.tenantDb, membership.context, {
      eventId: msg.eventId,
      eventName: msg.eventName,
      subscriptionId: msg.subscriptionId,
      userId: msg.userId,
      mode: "webhook",
      status: result.ok ? "delivered" : "failed",
      lastError: result.ok ? null : (result.error ?? `HTTP ${result.status ?? "error"}`),
    });
    if (result.ok) return "ack";
    if (result.status === 410 || result.status === 413) return "ack";
    return "retry";
  } finally {
    await opened.close();
  }
}

export async function handleEventQueueBatch(
  batch: EventQueueBatchLike,
  env: Env,
  deps: Omit<EventWorkerDeps, "db" | "openTenantDb"> & { db?: D1Database }
): Promise<void> {
  const deploymentMode = parseDeploymentMode(env.DEPLOYMENT_ENV);
  if (!eventsQueueKindForMode(batch.queue, deploymentMode)) {
    throw new Error(
      "Event batch queue does not match this deployment environment"
    );
  }
  const db = deps.db ?? env.DB;
  const fullDeps: EventWorkerDeps = {
    db,
    getUserSubscription: deps.getUserSubscription,
    eventsQueue: (env as unknown as { EVENTS?: EventQueueProducer }).EVENTS,
    fetcher: deps.fetcher,
    webhookSecret: deps.webhookSecret,
    openTenantDb: async (tenant) => {
      const { client } = await createTenantDbClient(tenant, env);
      return {
        tenantDb: createTenantDbFromClient(client),
        close: async () => {
          await client.end().catch(() => {});
        },
      };
    },
  };
  for (const message of batch.messages) {
    try {
      const body = message.body as EventQueueBody | null;
      if (!body || typeof body !== "object" || (body as { version?: unknown }).version !== 1) {
        logEvent({ event: "event_message_invalid", queue: batch.queue });
        message.ack();
        continue;
      }
      const kind = (body as { kind?: unknown }).kind;
      if (kind === "publish_outbox") {
        const result = await handlePublishOutboxMessage(body as EventQueueMessage, fullDeps);
        if (result === "ack") message.ack(); else message.retry();
      } else if (kind === "deliver_webhook") {
        const result = await handleDeliverWebhookMessage(body as EventDeliveryMessage, fullDeps);
        if (result === "ack") message.ack(); else message.retry();
      } else {
        logEvent({ event: "event_message_unknown_kind", queue: batch.queue });
        message.ack();
      }
    } catch {
      // Keep the log to safe fields only; raw errors can carry query or
      // connection details.
      logEvent({
        event: "event_message_retry",
        queue: batch.queue,
      });
      try {
        message.retry();
      } catch {
        // ignore
      }
    }
  }
}
export interface SweepDeps {
  db: D1Database;
  eventsQueue: EventQueueProducer;
  openTenantDb: (tenant: TenantContext) => Promise<EventTenantDbHandle>;
}

export async function sweepPendingOutbox(deps: SweepDeps): Promise<{ tenants: number; published: number }> {
  // Service identity: enumerate tenants from D1 (no end-user). One tenant per tx.
  const tenantsRes = await deps.db
    .prepare("SELECT org_id, tier, database_binding FROM tenants")
    .all<{ org_id: string; tier: string; database_binding: string }>();
  const tenants = tenantsRes.results ?? [];
  let published = 0;
  for (const t of tenants) {
    const orgId = String(t.org_id);
    if (!orgId) continue;
    const tier = t.tier === "enterprise" ? "enterprise" : "shared";
    const databaseBinding = typeof t.database_binding === "string" && t.database_binding.length > 0
      ? t.database_binding
      : (tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE");
    const tenant: TenantContext = {
      orgId,
      userId: "system:sweep",
      role: "member",
      tier,
      databaseBinding,
    };
    let opened: EventTenantDbHandle | null = null;
    try {
      opened = await deps.openTenantDb(tenant);
      const pending = await opened.tenantDb.forTenant({ orgId }, async (tx) => {
        const res = await tx.query(
          `select event_id, event_name
           from event_outbox
           where org_id = $1 and status = 'pending'
           order by sequence asc
           limit 50`,
          [orgId]
        );
        return res.rows.map((r) => {
          const row = r as Record<string, unknown>;
          return { eventId: String(row.event_id), eventName: String(row.event_name) };
        });
      });
      for (const ev of pending) {
        await deps.eventsQueue.send({
          version: 1,
          kind: "publish_outbox",
          orgId,
          userId: "system:sweep",
          requestId: crypto.randomUUID(),
          eventId: ev.eventId,
          eventName: ev.eventName as StockroomEventName,
        } as EventQueueMessage);
        published++;
      }

      // Also retry stuck pending webhook deliveries (message lost / never acked).
      // Only rows still pending and older than 60s are retried; the delivery
      // handler re-checks membership and DO subscription before sending.
      const stuck = await opened.tenantDb.forTenant({ orgId }, async (tx) => {
        const res = await tx.query(
          `select d.event_id, d.subscription_id, d.user_id, d.event_name,
                  o.payload, o.occurred_at, o.sequence,
                  s.target_url
           from event_deliveries d
           join event_outbox o
             on o.org_id = d.org_id and o.event_id = d.event_id
           join event_subscriber_index s
             on s.org_id = d.org_id and s.subscription_id = d.subscription_id and s.event_name = d.event_name
           where d.org_id = $1
             and d.status = 'pending'
             and d.mode = 'webhook'
             and d.updated_at < now() - interval '60 seconds'
           order by d.updated_at asc
           limit 50`,
          [orgId]
        );
        return res.rows.map((r) => {
          const row = r as Record<string, unknown>;
          return {
            eventId: String(row.event_id),
            subscriptionId: String(row.subscription_id),
            userId: String(row.user_id),
            eventName: String(row.event_name) as StockroomEventName,
            payload: (row.payload ?? {}) as Record<string, unknown>,
            occurredAt: new Date(String(row.occurred_at)).toISOString(),
            sequence: Number(row.sequence ?? 0),
            targetUrl: String(row.target_url ?? ""),
          };
        });
      });
      for (const d of stuck) {
        if (!d.targetUrl) continue;
        await deps.eventsQueue.send({
          version: 1,
          kind: "deliver_webhook",
          orgId,
          userId: d.userId,
          requestId: crypto.randomUUID(),
          eventId: d.eventId,
          eventName: d.eventName,
          subscriptionId: d.subscriptionId,
          targetUrl: d.targetUrl,
          payload: d.payload,
          occurredAt: d.occurredAt,
          sequence: d.sequence,
        } as EventDeliveryMessage);
        published++;
      }
    } catch {
      logEvent({ event: "event_sweep_tenant_error", orgId });
    } finally {
      if (opened) await opened.close().catch(() => {});
    }
  }
  return { tenants: tenants.length, published };
}

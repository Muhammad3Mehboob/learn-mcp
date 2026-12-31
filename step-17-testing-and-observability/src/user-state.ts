// Per-user state in a Cloudflare Durable Object
// ============================================================================
// One UserState object per signed-in user, named by tenantObjectName(tenant)
// = `org:<orgId>:user:<userId>` (from the verified token, never from tool
// input). The object holds the two pieces of state that must be exact and
// short-lived, and so do not belong in Neon or Workers KV:
//
//   1. the user's draft order, built across several tool calls, and
//   2. the timestamp log behind the write-tool rate limit.
//
// The Worker's /mcp handler stays stateless: each request gets the user's
// object stub and calls its RPC methods. Durable Objects run one instance per
// name, so all requests for a user reach the same object and its storage is
// strongly consistent. We never keep state in a module variable.
//
// The logic lives in UserStateCore so it can be tested without the runtime:
// the DurableObject class is a thin wrapper that hands it the object's
// storage. The core also serializes its own methods, so even two calls that
// arrive at the same moment (two tools called in parallel) run one at a time.

import { DurableObject } from "cloudflare:workers";

// At most this many write-tool calls per user in any sliding window.
export const WRITE_RATE_LIMIT = 20;
export const WRITE_RATE_WINDOW_MS = 60_000;

// At most this many read-tool calls per user in any sliding window. Read and
// write tools keep separate budgets, so a burst of reads cannot use up the
// budget for writes (or the other way round).
export const READ_RATE_LIMIT = 60;
export const READ_RATE_WINDOW_MS = 60_000;

// A draft the user hasn't touched for this long is deleted by the alarm.
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

// A "submitting" claim becomes stale after exactly two minutes (120,000 ms).
// At or after that age, a submit_draft retry checks Neon for the draft's order
// before releasing the claim; before 120,000 ms it is still in progress.
export const SUBMIT_CLAIM_STALE_MS = 120_000;

// When the alarm finds a draft that is still submitting it leaves it alone and
// looks again after this long. Never delete a draft while a submit is writing.
export const SUBMIT_ALARM_RETRY_MS = 10 * 60 * 1000;

// Keys inside this object's own storage. They need no company prefix because
// the object itself is already named for one company and one user.
const DRAFT_KEY = "draft";
const WRITE_RATE_KEY = "write-rate";
const READ_RATE_KEY = "read-rate";
const LAST_SUBMISSION_KEY = "last-submission";
const EVENT_SUBSCRIPTIONS_KEY = "event-subscriptions";

export interface DraftItem {
  product_id: string;
  quantity: number;
}

// draft      -> the user is editing it
// submitting -> one submit_draft call has claimed it and is writing to Neon
export type DraftStatus = "draft" | "submitting";

export interface DraftRecord {
  id: string;
  customer_id: string | null;
  items: DraftItem[];
  status: DraftStatus;
  created_at: number;
  updated_at: number;
  // Set when status becomes "submitting": the time of the claim. A retry uses
  // it to tell an in-flight submit from a stale one (see SUBMIT_CLAIM_STALE_MS).
  claimed_at?: number;
}

// The last draft that became an order. A successful submit records this and
// deletes the draft in one step, so a retry after success still returns the
// same order instead of "No draft" until the user starts a new draft.
export interface LastSubmission {
  draft_id: string;
  order_id: string;
}

export type RateLimitResult =
  | { allowed: true; remaining: number }
  | { allowed: false; retry_after_seconds: number };

export type WriteRateLimitResult = RateLimitResult;
export type ReadRateLimitResult = RateLimitResult;

export type AddToDraftInput = {
  customer_id?: string;
  items?: DraftItem[];
};

export type AddToDraftResult =
  | { ok: true; draft: DraftRecord }
  | { ok: false; reason: "submitting" | "validation"; message: string };

export type ClearDraftResult =
  | { ok: true; cleared: boolean }
  | { ok: false; reason: "submitting"; message: string };

export type ClaimSubmitResult =
  | { status: "no_draft" }
  | { status: "submitted"; draft_id: string; order_id: string }
  | { status: "in_progress"; draft_id: string; claimed_at: number }
  | { status: "stale_claim"; draft_id: string; claimed_at: number }
  | { status: "claimed"; draft: DraftRecord };

// The storage surface the core needs. DurableObjectStorage satisfies it; tests
// pass a small in-memory store.
export interface UserStateStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  setAlarm(scheduledTime: number): Promise<void>;
  getAlarm(): Promise<number | null>;
}

function newDraftId(): string {
  return `draft-${crypto.randomUUID()}`;
}

// ============================================================================
// UserStateCore: the draft + rate-limit logic over storage
// ============================================================================

export class UserStateCore {
  private readonly storage: UserStateStorage;
  private readonly now: () => number;
  // Runs core methods one at a time, in order, so two calls for the same user
  // can never read the same draft or counter value and both act on it. In the
  // Durable Object this is belt-and-braces on top of the runtime's own
  // single-instance, input-gated execution; in tests it makes racing calls
  // behave like they do in the object.
  private lock: Promise<void> = Promise.resolve();

  constructor(storage: UserStateStorage, now: () => number = Date.now) {
    this.storage = storage;
    this.now = now;
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.lock;
    let release!: () => void;
    this.lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  // --------------------------------------------------------------------
  // Rate limits: write tools and read tools each have their own sliding window
  // --------------------------------------------------------------------
  // Keeps the timestamps of the user's recent calls under a separate key per
  // kind. Every write tool checks the write budget and every read-only tool
  // checks the read budget; the count and the check are one atomic operation,
  // so two calls arriving together can't both take the last slot.
  async checkWriteRateLimit(): Promise<WriteRateLimitResult> {
    return this.checkRateLimit(
      WRITE_RATE_KEY,
      WRITE_RATE_LIMIT,
      WRITE_RATE_WINDOW_MS
    );
  }

  async checkReadRateLimit(): Promise<ReadRateLimitResult> {
    return this.checkRateLimit(
      READ_RATE_KEY,
      READ_RATE_LIMIT,
      READ_RATE_WINDOW_MS
    );
  }

  private async checkRateLimit(
    key: string,
    limit: number,
    windowMs: number
  ): Promise<RateLimitResult> {
    return this.exclusive(async () => {
      const now = this.now();
      const state = (await this.storage.get<{ calls: number[] }>(key)) ?? {
        calls: [],
      };
      const calls = state.calls
        .filter((t) => now - t < windowMs && t <= now)
        .sort((a, b) => a - b);

      if (calls.length >= limit) {
        // Keep the pruned list so storage doesn't grow with old timestamps.
        if (calls.length !== state.calls.length) {
          await this.storage.put(key, { calls });
        }
        const oldest = calls[0]!;
        const retryAfterMs = oldest + windowMs - now;
        return {
          allowed: false,
          retry_after_seconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
        };
      }

      calls.push(now);
      await this.storage.put(key, { calls });
      return { allowed: true, remaining: limit - calls.length };
    });
  }

  // --------------------------------------------------------------------
  // Draft order
  // --------------------------------------------------------------------
  async getDraft(): Promise<DraftRecord | null> {
    return this.exclusive(() => this.readDraft());
  }

  async addToDraft(input: AddToDraftInput): Promise<AddToDraftResult> {
    return this.exclusive(async () => {
      const now = this.now();
      const existing = await this.readDraft();

      if (existing?.status === "submitting") {
        return {
          ok: false,
          reason: "submitting",
          message:
            "A submit_draft call is already submitting this draft; wait for it to finish before changing the draft.",
        };
      }

      const hasItems = (input.items?.length ?? 0) > 0;
      if (input.customer_id === undefined && !hasItems) {
        return {
          ok: false,
          reason: "validation",
          message: "Provide customer_id, items, or both.",
        };
      }

      const continuing = existing !== null && existing.status === "draft";
      const base: DraftRecord = continuing
        ? { ...existing, items: existing.items.map((item) => ({ ...item })) }
        : {
            id: newDraftId(),
            customer_id: null,
            items: [],
            status: "draft",
            created_at: now,
            updated_at: now,
          };

      if (input.customer_id !== undefined) {
        base.customer_id = input.customer_id;
      }

      for (const item of input.items ?? []) {
        const line = base.items.find((i) => i.product_id === item.product_id);
        if (line) {
          const merged = line.quantity + item.quantity;
          if (merged > 1000) {
            return {
              ok: false,
              reason: "validation",
              message: `Quantity for product '${item.product_id}' would be ${merged}; the most one line may hold is 1000.`,
            };
          }
          line.quantity = merged;
        } else {
          if (base.items.length >= 50) {
            return {
              ok: false,
              reason: "validation",
              message:
                "A draft can hold at most 50 product lines; clear the draft or submit it before adding more.",
            };
          }
          base.items.push({
            product_id: item.product_id,
            quantity: item.quantity,
          });
        }
      }

      const draft: DraftRecord = {
        ...base,
        status: "draft",
        updated_at: now,
      };
      delete draft.claimed_at;
      await this.storage.put(DRAFT_KEY, draft);
      if (!continuing) {
        // A new draft starts the idempotency window over: retries now refer to
        // this draft, not the order submitted before it.
        await this.storage.delete(LAST_SUBMISSION_KEY);
      }
      await this.storage.setAlarm(draft.updated_at + DRAFT_TTL_MS);
      return { ok: true, draft };
    });
  }

  async clearDraft(): Promise<ClearDraftResult> {
    return this.exclusive(async () => {
      const draft = await this.readDraft();
      if (!draft) return { ok: true, cleared: false };
      if (draft.status === "submitting") {
        return {
          ok: false,
          reason: "submitting",
          message:
            "A submit_draft call is already submitting this draft; it clears the draft when it finishes.",
        };
      }
      await this.storage.delete(DRAFT_KEY);
      return { ok: true, cleared: true };
    });
  }

  // --------------------------------------------------------------------
  // Submit coordination
  // --------------------------------------------------------------------
  // Reads the draft and (when it is editable) claims it in one atomic call,
  // so a second submit can never claim the same draft while the first is
  // writing to Neon. When there is no draft, the last submission is returned
  // so a retry after success is still idempotent.
  async claimSubmit(): Promise<ClaimSubmitResult> {
    return this.exclusive(async () => {
      const now = this.now();
      const draft = await this.readDraft();
      if (!draft) {
        const last = await this.storage.get<LastSubmission>(LAST_SUBMISSION_KEY);
        if (last) {
          return {
            status: "submitted",
            draft_id: last.draft_id,
            order_id: last.order_id,
          };
        }
        return { status: "no_draft" };
      }

      if (draft.status === "submitting") {
        // If completeSubmit saved the last submission but the draft delete did
        // not finish, finish it here and return the recorded order at once.
        const last = await this.storage.get<LastSubmission>(LAST_SUBMISSION_KEY);
        if (last && last.draft_id === draft.id) {
          await this.storage.delete(DRAFT_KEY);
          return {
            status: "submitted",
            draft_id: last.draft_id,
            order_id: last.order_id,
          };
        }
        const claimedAt = draft.claimed_at ?? draft.updated_at;
        if (now - claimedAt >= SUBMIT_CLAIM_STALE_MS) {
          return {
            status: "stale_claim",
            draft_id: draft.id,
            claimed_at: claimedAt,
          };
        }
        return {
          status: "in_progress",
          draft_id: draft.id,
          claimed_at: claimedAt,
        };
      }

      const claimed: DraftRecord = {
        ...draft,
        status: "submitting",
        claimed_at: now,
        updated_at: now,
      };
      await this.storage.put(DRAFT_KEY, claimed);
      return { status: "claimed", draft: claimed };
    });
  }

  // Record the order the draft produced, then delete the draft. The last
  // submission is written first so there is never a moment with the draft
  // gone and no record of the order: if the delete does not finish or a call
  // dies before this runs, a retry finds the order by its draft ID
  // (orders.draft_id), or claimSubmit finishes the delete from the recorded
  // last submission. The record stays until the user starts a new draft.
  async completeSubmit(draftId: string, orderId: string): Promise<boolean> {
    return this.exclusive(async () => {
      const draft = await this.readDraft();
      if (draft && draft.id !== draftId) {
        // A different draft has started; do not overwrite its state.
        return false;
      }
      const last: LastSubmission = { draft_id: draftId, order_id: orderId };
      await this.storage.put(LAST_SUBMISSION_KEY, last);
      if (draft && draft.id === draftId) {
        await this.storage.delete(DRAFT_KEY);
      }
      return true;
    });
  }

  // Give a claimed draft back to the user (the order was not saved, or a
  // stale claim is being retried). When claimedAt is given the release only
  // applies if it is still the same claim, so a retry can't release a newer
  // submit's claim.
  async releaseClaim(draftId: string, claimedAt?: number): Promise<boolean> {
    return this.exclusive(async () => {
      const draft = await this.readDraft();
      if (!draft || draft.id !== draftId || draft.status !== "submitting") {
        return false;
      }
      if (claimedAt !== undefined && draft.claimed_at !== claimedAt) {
        return false;
      }
      const now = this.now();
      const released: DraftRecord = {
        ...draft,
        status: "draft",
        updated_at: now,
      };
      delete released.claimed_at;
      await this.storage.put(DRAFT_KEY, released);
      // The alarm was not advanced while the draft was submitting; restore it.
      await this.storage.setAlarm(now + DRAFT_TTL_MS);
      return true;
    });
  }

  // --------------------------------------------------------------------
  // Alarm: clear a draft left untouched for DRAFT_TTL_MS
  // --------------------------------------------------------------------
  async handleAlarm(): Promise<void> {
    return this.exclusive(async () => {
      const draft = await this.readDraft();
      if (!draft) return;
      const now = this.now();

      // Never delete a draft while a submit is in flight. Look again later.
      if (draft.status === "submitting") {
        await this.storage.setAlarm(now + SUBMIT_ALARM_RETRY_MS);
        return;
      }

      const expiresAt = draft.updated_at + DRAFT_TTL_MS;
      if (now < expiresAt) {
        await this.storage.setAlarm(expiresAt);
        return;
      }
      await this.storage.delete(DRAFT_KEY);
    });
  }

  // --------------------------------------------------------------------
  // Event subscriptions (source of truth per user; Neon has fan-out index)
  // --------------------------------------------------------------------
  async addEventSubscription(sub: EventSubscriptionRecord): Promise<EventSubscriptionRecord> {
    return this.exclusive(async () => {
      const subs = (await this.storage.get<EventSubscriptionRecord[]>(EVENT_SUBSCRIPTIONS_KEY)) ?? [];
      const existing = subs.find((s) => s.subscriptionId === sub.subscriptionId);
      if (existing) return existing;
      subs.push(sub);
      await this.storage.put(EVENT_SUBSCRIPTIONS_KEY, subs);
      return sub;
    });
  }

  async listEventSubscriptions(): Promise<EventSubscriptionRecord[]> {
    return this.exclusive(async () => {
      return (await this.storage.get<EventSubscriptionRecord[]>(EVENT_SUBSCRIPTIONS_KEY)) ?? [];
    });
  }

  async getEventSubscription(subscriptionId: string): Promise<EventSubscriptionRecord | null> {
    return this.exclusive(async () => {
      const subs = (await this.storage.get<EventSubscriptionRecord[]>(EVENT_SUBSCRIPTIONS_KEY)) ?? [];
      return subs.find((s) => s.subscriptionId === subscriptionId) ?? null;
    });
  }

  async removeEventSubscription(subscriptionId: string): Promise<boolean> {
    return this.exclusive(async () => {
      const subs = (await this.storage.get<EventSubscriptionRecord[]>(EVENT_SUBSCRIPTIONS_KEY)) ?? [];
      const next = subs.filter((s) => s.subscriptionId !== subscriptionId);
      if (next.length === subs.length) return false;
      await this.storage.put(EVENT_SUBSCRIPTIONS_KEY, next);
      return true;
    });
  }

  private async readDraft(): Promise<DraftRecord | null> {
    return (await this.storage.get<DraftRecord>(DRAFT_KEY)) ?? null;
  }
}

// ============================================================================
// UserState Durable Object
// ============================================================================
// The class is the RPC surface the Worker's tools call. Each method delegates
// to the core, which reads and writes this object's private storage. Storage
// writes are durable before the RPC response is sent, so a draft survives the
// object being restarted or moved.

export class UserState extends DurableObject<Env> {
  private readonly core: UserStateCore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.core = new UserStateCore(ctx.storage);
  }

  checkWriteRateLimit(): Promise<WriteRateLimitResult> {
    return this.core.checkWriteRateLimit();
  }

  checkReadRateLimit(): Promise<ReadRateLimitResult> {
    return this.core.checkReadRateLimit();
  }

  getDraft(): Promise<DraftRecord | null> {
    return this.core.getDraft();
  }

  addToDraft(input: AddToDraftInput): Promise<AddToDraftResult> {
    return this.core.addToDraft(input);
  }

  clearDraft(): Promise<ClearDraftResult> {
    return this.core.clearDraft();
  }

  claimSubmit(): Promise<ClaimSubmitResult> {
    return this.core.claimSubmit();
  }

  completeSubmit(draftId: string, orderId: string): Promise<boolean> {
    return this.core.completeSubmit(draftId, orderId);
  }

  releaseClaim(draftId: string, claimedAt?: number): Promise<boolean> {
    return this.core.releaseClaim(draftId, claimedAt);
  }

  alarm(): Promise<void> {
    return this.core.handleAlarm();
  }

  addEventSubscription(sub: EventSubscriptionRecord): Promise<EventSubscriptionRecord> {
    return this.core.addEventSubscription(sub);
  }

  listEventSubscriptions(): Promise<EventSubscriptionRecord[]> {
    return this.core.listEventSubscriptions();
  }

  getEventSubscription(subscriptionId: string): Promise<EventSubscriptionRecord | null> {
    return this.core.getEventSubscription(subscriptionId);
  }

  removeEventSubscription(subscriptionId: string): Promise<boolean> {
    return this.core.removeEventSubscription(subscriptionId);
  }
}

// The RPC surface the tools depend on. Tests pass any object with these
// methods (for example a UserStateCore or a small wrapper around it).
export interface EventSubscriptionRecord {
  subscriptionId: string;
  orgId: string;
  userId: string;
  eventName: "order.created" | "sales.threshold_reached";
  mode: "poll" | "webhook";
  targetUrl?: string;
  // Per-subscription Standard Webhooks secret (whsec_...). Required for webhook mode.
  webhookSecret?: string;
  // Set true only after URL verification succeeds.
  active?: boolean;
  minTotalCents?: number;
  month?: string;
  createdAt: string;
}

export interface UserStateApi {
  checkWriteRateLimit(): Promise<WriteRateLimitResult>;
  checkReadRateLimit(): Promise<ReadRateLimitResult>;
  getDraft(): Promise<DraftRecord | null>;
  addToDraft(input: AddToDraftInput): Promise<AddToDraftResult>;
  clearDraft(): Promise<ClearDraftResult>;
  claimSubmit(): Promise<ClaimSubmitResult>;
  completeSubmit(draftId: string, orderId: string): Promise<boolean>;
  releaseClaim(draftId: string, claimedAt?: number): Promise<boolean>;
  addEventSubscription(sub: EventSubscriptionRecord): Promise<EventSubscriptionRecord>;
  listEventSubscriptions(): Promise<EventSubscriptionRecord[]>;
  getEventSubscription(subscriptionId: string): Promise<EventSubscriptionRecord | null>;
  removeEventSubscription(subscriptionId: string): Promise<boolean>;
}

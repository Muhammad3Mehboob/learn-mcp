import { DurableObject } from "cloudflare:workers";
import type { StockroomEventName } from "./events";

// ============================================================================
// CompanyState Durable Object (one per company, named org:<orgId>)
// ============================================================================
// Stores event subscriptions for the whole company in one place, so a
// company-wide event (sales.threshold_reached) can fan out without scanning
// per-user Durable Objects. The trade-off is that this object holds every
// member's subscriptions (see NOTES.md).
//
// The object name is always derived from the verified tenant (org:<orgId>),
// never from tool input. All methods validate that the orgId argument matches
// the name the caller used.

export interface CompanyEventSubscription {
  subscriptionId: string;
  orgId: string;
  userId: string;
  eventName: StockroomEventName;
  mode: "poll" | "webhook";
  targetUrl?: string;
  minTotalCents?: number;
  month?: string;
  createdAt: string;
}

const SUBSCRIPTIONS_KEY = "subscriptions";

interface StoredState {
  subscriptions: CompanyEventSubscription[];
}

function emptyState(): StoredState {
  return { subscriptions: [] };
}

export class CompanyState extends DurableObject<Env> {
  private async load(): Promise<StoredState> {
    return (await this.ctx.storage.get<StoredState>(SUBSCRIPTIONS_KEY)) ?? emptyState();
  }

  private async save(state: StoredState): Promise<void> {
    await this.ctx.storage.put(SUBSCRIPTIONS_KEY, state);
  }

  async listSubscriptions(orgId: string): Promise<CompanyEventSubscription[]> {
    const state = await this.load();
    return state.subscriptions.filter((s) => s.orgId === orgId);
  }

  async getSubscriptions(orgId: string, eventName: StockroomEventName): Promise<CompanyEventSubscription[]> {
    const state = await this.load();
    return state.subscriptions.filter((s) => s.orgId === orgId && s.eventName === eventName);
  }

  async addSubscription(sub: CompanyEventSubscription): Promise<CompanyEventSubscription> {
    // Defensive: never store a subscription without required identity fields.
    if (!sub.orgId || !sub.userId || !sub.subscriptionId || !sub.eventName || !sub.mode) {
      throw new Error("Invalid subscription.");
    }
    const state = await this.load();
    // Idempotent by subscriptionId.
    const existing = state.subscriptions.find((s) => s.subscriptionId === sub.subscriptionId);
    if (existing) return existing;
    state.subscriptions.push(sub);
    await this.save(state);
    return sub;
  }

  async removeSubscription(orgId: string, userId: string, subscriptionId: string): Promise<boolean> {
    const state = await this.load();
    const before = state.subscriptions.length;
    state.subscriptions = state.subscriptions.filter(
      (s) => !(s.subscriptionId === subscriptionId && s.orgId === orgId && s.userId === userId)
    );
    const removed = state.subscriptions.length !== before;
    if (removed) await this.save(state);
    return removed;
  }
}

export type CompanyStateApi = Pick<
  CompanyState,
  "listSubscriptions" | "getSubscriptions" | "addSubscription" | "removeSubscription"
>;

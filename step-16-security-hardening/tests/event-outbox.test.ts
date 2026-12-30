import { describe, expect, it } from "vitest";
import {
  validateWebhookUrl,
  subscriptionMatchesEvent,
} from "../src/event-outbox";
import { ORDER_CREATED_EVENT, SALES_THRESHOLD_REACHED_EVENT } from "../src/events";

describe("webhook URL validation", () => {
  it("accepts an https public URL", () => {
    const result = validateWebhookUrl("https://example.com/hooks/stockroom");
    expect(result.ok).toBe(true);
  });

  it("rejects non-https URLs", () => {
    expect(validateWebhookUrl("http://example.com/hook").ok).toBe(false);
  });

  it("rejects localhost and local hosts", () => {
    expect(validateWebhookUrl("https://localhost/hook").ok).toBe(false);
    expect(validateWebhookUrl("https://service.local/hook").ok).toBe(false);
    expect(validateWebhookUrl("https://foo.internal/hook").ok).toBe(false);
  });

  it("rejects private and loopback IP literals", () => {
    expect(validateWebhookUrl("https://127.0.0.1/hook").ok).toBe(false);
    expect(validateWebhookUrl("https://10.0.0.5/hook").ok).toBe(false);
    expect(validateWebhookUrl("https://192.168.1.2/hook").ok).toBe(false);
    expect(validateWebhookUrl("https://169.254.169.254/latest/meta-data").ok).toBe(false);
    expect(validateWebhookUrl("https://[::1]/hook").ok).toBe(false);
  });

  it("rejects URLs with userinfo", () => {
    expect(validateWebhookUrl("https://user:pass@example.com/hook").ok).toBe(false);
  });
});

describe("subscription matching", () => {
  it("matches order.created by minTotalCents", () => {
    const sub = {
      subscriptionId: "s1",
      orgId: "org_a",
      userId: "u1",
      eventName: ORDER_CREATED_EVENT,
      mode: "webhook" as const,
      targetUrl: "https://example.com",
      minTotalCents: 5000,
    };
    expect(subscriptionMatchesEvent(sub, ORDER_CREATED_EVENT, { totalCents: 5000 })).toBe(true);
    expect(subscriptionMatchesEvent(sub, ORDER_CREATED_EVENT, { totalCents: 4999 })).toBe(false);
  });

  it("matches sales.threshold_reached by month", () => {
    const sub = {
      subscriptionId: "s2",
      orgId: "org_a",
      userId: "u1",
      eventName: SALES_THRESHOLD_REACHED_EVENT,
      mode: "poll" as const,
      month: "2026-12",
    };
    expect(subscriptionMatchesEvent(sub, SALES_THRESHOLD_REACHED_EVENT, { month: "2026-12" })).toBe(true);
    expect(subscriptionMatchesEvent(sub, SALES_THRESHOLD_REACHED_EVENT, { month: "2026-11" })).toBe(false);
  });

  it("does not match across event names", () => {
    const sub = {
      subscriptionId: "s3",
      orgId: "org_a",
      userId: "u1",
      eventName: ORDER_CREATED_EVENT,
      mode: "poll" as const,
    };
    expect(subscriptionMatchesEvent(sub, SALES_THRESHOLD_REACHED_EVENT, { month: "2026-12" })).toBe(false);
  });
});

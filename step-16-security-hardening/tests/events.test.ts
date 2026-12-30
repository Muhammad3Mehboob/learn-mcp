import { describe, it, expect } from "vitest";
import {
  EVENT_DEFINITIONS,
  EVENTS_EXTENSION_ID,
  ORDER_CREATED_EVENT,
  OrderCreatedArgsSchema,
  OrderCreatedPayloadSchema,
  SALES_THRESHOLD_REACHED_EVENT,
  SalesThresholdReachedArgsSchema,
  SalesThresholdReachedPayloadSchema,
  orderCreatedEventId,
  salesThresholdReachedEventId,
} from "../src/events";

// Step 16 event definitions: small payloads, strict schemas, deterministic
// event IDs and events/list descriptors. No delivery code is exercised here.

describe("Stockroom event definitions", () => {
  it("uses the Events extension id and defines both event names", () => {
    expect(EVENTS_EXTENSION_ID).toBe("io.modelcontextprotocol/events");
    expect(EVENT_DEFINITIONS.map((event) => event.name)).toEqual([
      ORDER_CREATED_EVENT,
      SALES_THRESHOLD_REACHED_EVENT,
    ]);
  });

  it("order.created accepts a minimal payload and rejects extra fields", () => {
    const payload = {
      orderId: "order-123",
      customerName: "Dana Create",
      totalCents: 2450,
      itemCount: 2,
      currency: "USD",
    };
    expect(OrderCreatedPayloadSchema.parse(payload)).toEqual(payload);
    expect(() =>
      OrderCreatedPayloadSchema.parse({
        ...payload,
        email: "dana.create@example.com",
      })
    ).toThrow();
  });

  it("order.created payload carries no full customer record fields", () => {
    const properties = EVENT_DEFINITIONS[0].payloadSchema.properties as Record<
      string,
      unknown
    >;
    expect(Object.keys(properties).sort()).toEqual([
      "currency",
      "customerName",
      "itemCount",
      "orderId",
      "totalCents",
    ]);
  });

  it("order.created caps customerName and rejects negative totals", () => {
    const base = {
      orderId: "order-123",
      customerName: "Dana Create",
      totalCents: 2450,
      itemCount: 2,
      currency: "USD",
    };
    expect(() =>
      OrderCreatedPayloadSchema.parse({
        ...base,
        customerName: "x".repeat(201),
      })
    ).toThrow();
    expect(() =>
      OrderCreatedPayloadSchema.parse({ ...base, totalCents: -1 })
    ).toThrow();
  });

  it("order.created subscription arguments accept an optional minimum total", () => {
    expect(OrderCreatedArgsSchema.parse({})).toEqual({});
    expect(OrderCreatedArgsSchema.parse({ minTotalCents: 10000 })).toEqual({
      minTotalCents: 10000,
    });
    expect(() =>
      OrderCreatedArgsSchema.parse({ minTotalCents: -1 })
    ).toThrow();
  });

  it("sales.threshold_reached accepts a minimal payload and validates the month", () => {
    const payload = {
      month: "2026-12",
      totalCents: 500000,
      thresholdCents: 500000,
      currency: "USD",
    };
    expect(SalesThresholdReachedPayloadSchema.parse(payload)).toEqual(payload);
    expect(() =>
      SalesThresholdReachedPayloadSchema.parse({
        ...payload,
        month: "2026-13",
      })
    ).toThrow();
  });

  it("sales.threshold_reached subscription arguments accept an optional month", () => {
    expect(SalesThresholdReachedArgsSchema.parse({})).toEqual({});
    expect(SalesThresholdReachedArgsSchema.parse({ month: "2026-12" })).toEqual(
      { month: "2026-12" }
    );
    expect(() =>
      SalesThresholdReachedArgsSchema.parse({ month: "December" })
    ).toThrow();
  });

  it("event IDs are deterministic and distinct per upstream change", () => {
    expect(orderCreatedEventId("order-1")).toBe("order.created:order-1");
    expect(orderCreatedEventId("order-1")).toBe(
      orderCreatedEventId("order-1")
    );
    expect(orderCreatedEventId("order-1")).not.toBe(
      orderCreatedEventId("order-2")
    );
    expect(salesThresholdReachedEventId("org-a", "2026-12")).toBe(
      "sales.threshold_reached:org-a:2026-12"
    );
    expect(salesThresholdReachedEventId("org-a", "2026-12")).not.toBe(
      salesThresholdReachedEventId("org-b", "2026-12")
    );
  });

  it("descriptors advertise only implemented delivery modes and include JSON schemas", () => {
    for (const definition of EVENT_DEFINITIONS) {
      expect(definition.delivery).toEqual(["poll", "webhook"]);
      expect(definition.inputSchema).toMatchObject({ type: "object" });
      expect(definition.payloadSchema).toMatchObject({ type: "object" });
      expect(definition.inputSchema).not.toHaveProperty("$schema");
      expect(definition.payloadSchema).not.toHaveProperty("$schema");
    }
  });
});

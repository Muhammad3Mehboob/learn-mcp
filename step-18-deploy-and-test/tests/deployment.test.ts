import { describe, expect, it } from "vitest";
import {
  DEPLOYMENT_MODES,
  eventsQueueKindForMode,
  orderImportsQueueKindForMode,
  parseDeploymentMode,
  PRODUCTION_RESOURCE_NAMES,
  publicOriginFor,
  resourceNamesFor,
} from "../src/deployment";
import { ORDER_IMPORTS_DLQ, ORDER_IMPORTS_QUEUE } from "../src/imports";
import { EVENTS_DLQ, EVENTS_QUEUE } from "../src/event-outbox";
import {
  REPORT_WORKFLOW_NAME,
  reportWorkflowNameFor,
} from "../src/reports";

// The deployment mode and resource names are the single source of truth for
// config and runtime dispatch. These tests keep staging and production names
// distinct so one Worker can never consume the other environment's queues.

describe("deployment mode parsing", () => {
  it("accepts the four supported modes", () => {
    for (const mode of DEPLOYMENT_MODES) {
      expect(parseDeploymentMode(mode)).toBe(mode);
    }
  });

  it("throws on a missing or unknown mode instead of falling back", () => {
    expect(() => parseDeploymentMode(undefined)).toThrow(/Unknown or missing/);
    expect(() => parseDeploymentMode("")).toThrow(/Unknown or missing/);
    expect(() => parseDeploymentMode("prod")).toThrow(/Unknown or missing/);
    expect(() => parseDeploymentMode("staging ")).toThrow(/Unknown or missing/);
  });
});

describe("environment resource names", () => {
  it("keeps the expected production names", () => {
    expect(PRODUCTION_RESOURCE_NAMES.workerName).toBe("learn-mcp-step-18");
    expect(PRODUCTION_RESOURCE_NAMES.d1Name).toBe("learn-mcp-step-18-auth");
    expect(PRODUCTION_RESOURCE_NAMES.settingsKvName).toBe(
      "learn-mcp-step-18-settings"
    );
    expect(PRODUCTION_RESOURCE_NAMES.queues).toEqual({
      orderImports: "learn-mcp-step-18-order-imports",
      orderImportsDlq: "learn-mcp-step-18-order-imports-dlq",
      events: "learn-mcp-step-18-events",
      eventsDlq: "learn-mcp-step-18-events-dlq",
    });
    expect(PRODUCTION_RESOURCE_NAMES.workflowName).toBe(
      "learn-mcp-step-18-sales-report"
    );
  });

  it("keeps production runtime defaults equal to the production names", () => {
    expect(ORDER_IMPORTS_QUEUE).toBe(
      PRODUCTION_RESOURCE_NAMES.queues.orderImports
    );
    expect(ORDER_IMPORTS_DLQ).toBe(
      PRODUCTION_RESOURCE_NAMES.queues.orderImportsDlq
    );
    expect(EVENTS_QUEUE).toBe(PRODUCTION_RESOURCE_NAMES.queues.events);
    expect(EVENTS_DLQ).toBe(PRODUCTION_RESOURCE_NAMES.queues.eventsDlq);
    expect(REPORT_WORKFLOW_NAME).toBe(
      PRODUCTION_RESOURCE_NAMES.workflowName
    );
    expect(reportWorkflowNameFor("production")).toBe(
      REPORT_WORKFLOW_NAME
    );
  });

  it("keeps worker, database, KV, queue and Workflow names distinct per mode", () => {
    const names = DEPLOYMENT_MODES.map(resourceNamesFor);
    const values = names.flatMap((entry) => [
      entry.workerName,
      entry.d1Name,
      entry.settingsKvName,
      entry.queues.orderImports,
      entry.queues.orderImportsDlq,
      entry.queues.events,
      entry.queues.eventsDlq,
      entry.workflowName,
    ]);
    expect(new Set(values).size).toBe(values.length);
  });

  it("uses the approved workers.dev origins and localhost for local modes", () => {
    expect(publicOriginFor("production")).toBe(
      "https://learn-mcp-step-18.mehboobmuhammad125.workers.dev"
    );
    expect(publicOriginFor("staging")).toBe(
      "https://learn-mcp-step-18-staging.mehboobmuhammad125.workers.dev"
    );
    expect(publicOriginFor("dev")).toBe("http://localhost:5173");
    expect(publicOriginFor("test")).toBe("http://localhost:5173");
  });
});

describe("mode-scoped queue dispatch", () => {
  it("recognises only the queues of the target environment", () => {
    for (const mode of DEPLOYMENT_MODES) {
      const queues = resourceNamesFor(mode).queues;
      expect(orderImportsQueueKindForMode(queues.orderImports, mode)).toBe(
        "main"
      );
      expect(orderImportsQueueKindForMode(queues.orderImportsDlq, mode)).toBe(
        "dlq"
      );
      expect(eventsQueueKindForMode(queues.events, mode)).toBe("main");
      expect(eventsQueueKindForMode(queues.eventsDlq, mode)).toBe("dlq");
    }
  });

  it("rejects another environment's queue in both directions", () => {
    expect(
      orderImportsQueueKindForMode(
        resourceNamesFor("staging").queues.orderImports,
        "production"
      )
    ).toBeNull();
    expect(
      orderImportsQueueKindForMode(
        resourceNamesFor("production").queues.orderImportsDlq,
        "staging"
      )
    ).toBeNull();
    expect(
      eventsQueueKindForMode(
        resourceNamesFor("staging").queues.events,
        "production"
      )
    ).toBeNull();
    expect(
      eventsQueueKindForMode(
        resourceNamesFor("production").queues.eventsDlq,
        "staging"
      )
    ).toBeNull();
    expect(orderImportsQueueKindForMode("some-other-queue", "dev")).toBeNull();
    expect(eventsQueueKindForMode("some-other-queue", "test")).toBeNull();
  });
});

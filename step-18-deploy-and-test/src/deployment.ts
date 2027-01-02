// Deployment modes and the resource names derived from them.
//
// This module is imported by cloudflare.config.ts (evaluated by the Cloudflare
// CLI in Node) and by Worker code (bundled for workerd), so it must stay pure:
// no bindings, no secrets and no Node APIs.
//
// Queue and Workflow names are unique per Cloudflare account. Keeping them in
// one place means config, runtime dispatch and tests cannot drift apart.

export const DEPLOYMENT_MODES = ["dev", "staging", "production", "test"] as const;
export type DeploymentMode = (typeof DEPLOYMENT_MODES)[number];

export interface DeploymentResourceNames {
  mode: DeploymentMode;
  workerName: string;
  d1Name: string;
  settingsKvName: string;
  queues: {
    orderImports: string;
    orderImportsDlq: string;
    events: string;
    eventsDlq: string;
  };
  workflowName: string;
}

export function parseDeploymentMode(value: string | undefined): DeploymentMode {
  if (value && (DEPLOYMENT_MODES as readonly string[]).includes(value)) {
    return value as DeploymentMode;
  }
  throw new Error(
    `Unknown or missing deployment mode: ${JSON.stringify(value)}. Expected one of: ${DEPLOYMENT_MODES.join(", ")}.`
  );
}

export function resourceNamesFor(mode: DeploymentMode): DeploymentResourceNames {
  const workerName =
    mode === "production"
      ? "learn-mcp-step-18"
      : `learn-mcp-step-18-${mode}`;
  const prefix = workerName;
  const environmentSuffix = mode === "production" ? "" : `-${mode}`;
  return {
    mode,
    workerName,
    d1Name: `learn-mcp-step-18-auth${environmentSuffix}`,
    settingsKvName: `learn-mcp-step-18-settings${environmentSuffix}`,
    queues: {
      orderImports: `${prefix}-order-imports`,
      orderImportsDlq: `${prefix}-order-imports-dlq`,
      events: `${prefix}-events`,
      eventsDlq: `${prefix}-events-dlq`,
    },
    workflowName: `${prefix}-sales-report`,
  };
}

export function publicOriginFor(mode: DeploymentMode): string {
  switch (mode) {
    case "production":
      return "https://learn-mcp-step-18.mehboobmuhammad125.workers.dev";
    case "staging":
      return "https://learn-mcp-step-18-staging.mehboobmuhammad125.workers.dev";
    case "dev":
    case "test":
      return "http://localhost:5173";
  }
}

export const PRODUCTION_RESOURCE_NAMES = resourceNamesFor("production");

export type QueueKind = "main" | "dlq";

/**
 * Map a queue name to its role only when it belongs to the requested
 * environment. Returns null for another environment's queue, so a Worker can
 * never consume or misclassify a neighbour's batch.
 */
export function orderImportsQueueKindForMode(
  queue: string,
  mode: DeploymentMode
): QueueKind | null {
  const queues = resourceNamesFor(mode).queues;
  if (queue === queues.orderImports) return "main";
  if (queue === queues.orderImportsDlq) return "dlq";
  return null;
}

export function eventsQueueKindForMode(
  queue: string,
  mode: DeploymentMode
): QueueKind | null {
  const queues = resourceNamesFor(mode).queues;
  if (queue === queues.events) return "main";
  if (queue === queues.eventsDlq) return "dlq";
  return null;
}

// Helpers for unit tests and domain helpers that receive a batch without an
// Env binding. Production dispatch always uses the *ForMode variants above.
export function orderImportsQueueKind(queue: string): QueueKind | null {
  for (const mode of DEPLOYMENT_MODES) {
    const kind = orderImportsQueueKindForMode(queue, mode);
    if (kind) return kind;
  }
  return null;
}

export function eventsQueueKind(queue: string): QueueKind | null {
  for (const mode of DEPLOYMENT_MODES) {
    const kind = eventsQueueKindForMode(queue, mode);
    if (kind) return kind;
  }
  return null;
}

export function isOrderImportsDlqName(queue: string): boolean {
  return orderImportsQueueKind(queue) === "dlq";
}

export function isOrderImportsQueueName(queue: string): boolean {
  return orderImportsQueueKind(queue) !== null;
}

export function isEventsQueueName(queue: string): boolean {
  return eventsQueueKind(queue) !== null;
}

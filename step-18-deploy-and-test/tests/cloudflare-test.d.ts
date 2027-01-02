declare module "cloudflare:test" {
  export const env: Record<string, unknown>;
  export const SELF: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
  export function applyD1Migrations(db: D1Database, migrations: unknown): Promise<void>;
  export function createExecutionContext(): ExecutionContext;
  export function waitOnExecutionContext(ctx: ExecutionContext): Promise<void>;
  export function createMessageBatch<T>(queue: string, messages: T[]): unknown;
  export function getQueueResult(batch: unknown, name: string): Promise<unknown>;
}

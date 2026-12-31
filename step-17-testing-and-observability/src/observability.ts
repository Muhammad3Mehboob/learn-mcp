// Small observability helpers for structured spans around external calls.
//
// Workers Logs captures console output; with observability.traces enabled in
// cloudflare.config.ts, traces are also exported by the platform. These helpers
// emit a structured "span" event (name, duration_ms, ok, error_type) so DB,
// queue and workflow calls are visible in logs even without a custom exporter.
// Never log secrets, SQL text, arguments, rows or personal data.

import { errorTypeOf } from "./audit";

export async function withSpan<T>(
  name: string,
  attrs: Record<string, string | number | boolean | undefined>,
  fn: () => Promise<T>
): Promise<T> {
  const start = Date.now();
  try {
    const value = await fn();
    logSpan(name, start, true, attrs);
    return value;
  } catch (err) {
    logSpan(name, start, false, { ...attrs, error_type: errorTypeOf(err) });
    throw err;
  }
}

function logSpan(
  name: string,
  startMs: number,
  ok: boolean,
  attrs: Record<string, string | number | boolean | undefined>
): void {
  try {
    const line: Record<string, unknown> = {
      event: "span",
      span: name,
      duration_ms: Math.max(0, Date.now() - startMs),
      ok,
      time: new Date().toISOString(),
    };
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined) line[k] = v;
    }
    console.error(JSON.stringify(line));
  } catch {
    // Logging must never break the operation.
  }
}

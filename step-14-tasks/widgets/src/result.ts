// Small, dependency-free helpers for reading tool results safely.
//
// Tool results are untrusted data from the widget's point of view: a host can
// strip structuredContent, send a file-pointer string instead of an oversized
// result, or forward an error. These helpers never throw.

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function firstText(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (
      isRecord(block) &&
      block.type === "text" &&
      typeof block.text === "string"
    ) {
      return block.text;
    }
  }
  return null;
}

// Parse text content only when it looks like a JSON object. The human-readable
// text summary and a host's "result too large" file-pointer string both fail
// this check and return null without throwing.
export function parseJsonRecord(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Accept numbers and numeric strings (Postgres numeric columns sometimes arrive
// as strings), but reject booleans, blanks and NaN.
export function asFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

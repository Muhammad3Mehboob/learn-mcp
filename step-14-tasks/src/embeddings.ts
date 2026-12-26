// ============================================================================
// Embeddings with Workers AI (bge-m3)
// ============================================================================
// Passages, product descriptions and questions must all be embedded with the
// same model: vectors from two different models are not comparable even when
// both have 1,024 numbers, because each model defines its own vector space.
// Every vector is checked to have exactly 1,024 finite numbers before it is
// stored or used in a search; a mismatch fails loudly instead of being padded
// or truncated.
//
// Tests and CI select the deterministic test embedder with EMBEDDER=test, so
// they need no Workers AI network call and no Cloudflare login.

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;
export const EMBEDDER_ENV_VAR = "EMBEDDER";

export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

// The Worker's Ai binding satisfies this narrow shape; tests can pass a small
// fake without constructing a real Workers AI binding.
export interface EmbeddingAi {
  run(
    model: string,
    input: { text: string | string[] }
  ): Promise<unknown>;
}

export interface EmbeddingEnvironment {
  AI?: EmbeddingAi;
  EMBEDDER?: string;
}

export type EmbedderMode = "workers-ai" | "test";

function readProcessEnv(name: string): string | undefined {
  try {
    if (typeof process !== "undefined" && process.env) {
      const value = process.env[name];
      return typeof value === "string" ? value : undefined;
    }
  } catch {
    // Environments without process.env simply have no override.
  }
  return undefined;
}

/**
 * Read EMBEDDER from the Worker's env binding first, then from process.env in
 * Node scripts and the test runner. Unset (or "workers-ai") uses Workers AI;
 * "test" uses the deterministic test embedder. Any other value fails loudly
 * instead of silently choosing a model.
 */
export function resolveEmbedderMode(
  env?: Pick<EmbeddingEnvironment, "EMBEDDER">
): EmbedderMode {
  const bindingValue =
    typeof env?.EMBEDDER === "string" && env.EMBEDDER.trim() !== ""
      ? env.EMBEDDER
      : undefined;
  const raw = (bindingValue ?? readProcessEnv(EMBEDDER_ENV_VAR) ?? "")
    .trim()
    .toLowerCase();
  if (raw === "" || raw === "workers-ai" || raw === "workers_ai" || raw === "ai") {
    return "workers-ai";
  }
  if (raw === "test") return "test";
  throw new EmbeddingError(
    `Unknown ${EMBEDDER_ENV_VAR} value "${bindingValue ?? raw}". ` +
      'Use "test" for the deterministic test embedder, or leave it unset for Workers AI.'
  );
}

export function validateEmbeddingVector(
  vector: unknown,
  index = 0
): number[] {
  if (!Array.isArray(vector)) {
    throw new EmbeddingError(
      `Embedding vector ${index} is not an array of numbers.`
    );
  }
  if (vector.length !== EMBEDDING_DIMENSIONS) {
    throw new EmbeddingError(
      `Embedding vector ${index} has ${vector.length} numbers, but ${EMBEDDING_MODEL} ` +
        `must return exactly ${EMBEDDING_DIMENSIONS}. Refusing to use it.`
    );
  }
  for (let i = 0; i < vector.length; i++) {
    const value = vector[i];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new EmbeddingError(
        `Embedding vector ${index} has a non-finite value at position ${i}.`
      );
    }
  }
  return vector as number[];
}

/**
 * Extract the embedding vectors from a bge-m3 response (either `{ data }`
 * from Workers AI or a REST `result` wrapper) and verify that there is one
 * vector per input and that every vector has exactly 1,024 finite numbers.
 */
export function validateEmbeddingVectors(
  raw: unknown,
  expectedCount: number
): number[][] {
  if (!raw || typeof raw !== "object") {
    throw new EmbeddingError("Embedding response was not an object.");
  }
  const record = raw as { data?: unknown; response?: unknown };
  const candidate = record.data !== undefined ? record.data : record.response;
  if (!Array.isArray(candidate)) {
    throw new EmbeddingError(
      "Embedding response did not contain a vector array (data/response)."
    );
  }
  if (candidate.length !== expectedCount) {
    throw new EmbeddingError(
      `Embedding response returned ${candidate.length} vector(s) for ${expectedCount} input(s).`
    );
  }
  return candidate.map((vector, index) =>
    validateEmbeddingVector(vector, index)
  );
}

function normalizeTexts(input: string | string[]): string[] {
  const texts = Array.isArray(input) ? input : [input];
  if (texts.length === 0) {
    throw new EmbeddingError("embed() requires at least one text.");
  }
  for (let i = 0; i < texts.length; i++) {
    if (typeof texts[i] !== "string" || texts[i].trim().length === 0) {
      throw new EmbeddingError(
        `embed() requires every text to be a non-empty string (index ${i}).`
      );
    }
  }
  return texts;
}

function hashToken(token: string): number {
  // FNV-1a, 32-bit: tiny, fast and stable across runtimes.
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i++) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

// Small English stop-word list so the test embedder compares meaning-bearing
// words, not "the" and "for".
const TEST_STOPWORDS = new Set([
  "a", "an", "and", "any", "are", "as", "at", "be", "been", "before", "between",
  "but", "by", "can", "could", "did", "do", "does", "during", "each", "for",
  "from", "had", "has", "have", "how", "i", "if", "in", "into", "is", "it", "its",
  "may", "me", "more", "most", "my", "of", "on", "or", "other", "our", "out",
  "over", "should", "so", "than", "that", "the", "their", "them", "then", "there",
  "these", "they", "this", "to", "under", "up", "was", "we", "were", "what", "when",
  "where", "which", "who", "why", "will", "with", "without", "would", "you", "your",
]);

// Light plural/past stripping so "discounts", "discounted" and "discount" hash
// to the same word feature.
function stemTestToken(token: string): string {
  if (token.length <= 3 || /^\d+$/.test(token)) return token;
  let stem = token;
  if (stem.endsWith("ies") && stem.length > 4) {
    stem = stem.slice(0, -3) + "y";
  } else if (stem.endsWith("es") && stem.length > 4) {
    stem = stem.slice(0, -2);
  } else if (stem.endsWith("s") && !stem.endsWith("ss")) {
    stem = stem.slice(0, -1);
  }
  if (stem.endsWith("ing") && stem.length > 5) {
    stem = stem.slice(0, -3);
  } else if (stem.endsWith("ed") && stem.length > 4) {
    stem = stem.slice(0, -2);
  }
  return stem;
}

function addTestFeature(
  vector: number[],
  feature: string,
  weight: number
): void {
  const index = hashToken(feature) % EMBEDDING_DIMENSIONS;
  const sign = (hashToken(`sign:${feature}`) & 1) === 0 ? 1 : -1;
  vector[index] = (vector[index] ?? 0) + sign * weight;
}

/**
 * Deterministic, offline embedder for unit tests and CI. It hashes lowercased
 * word stems and their character trigrams (for near forms such as "approve"
 * and "approval") into a 1,024-dimension signed feature vector and normalises
 * it, so passages and questions that share content words get a meaningful
 * cosine similarity and an unrelated question gets near-zero similarity. It is
 * not the real model: measured runs and the stored passages use bge-m3.
 */
export function deterministicTestEmbedding(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const rawTokens = text.toLowerCase().match(/[\p{L}\p{N}]+(?:[-'][\p{L}\p{N}]+)*/gu) ?? [];
  for (const rawToken of rawTokens) {
    // Keep hyphenated words addressable both whole and in parts ("special-order").
    const parts = rawToken.split(/[-']/).filter((part) => part.length > 0);
    for (const token of parts) {
      if (token.length <= 1 || TEST_STOPWORDS.has(token)) continue;
      const stem = stemTestToken(token);
      const numeric = /^\d+$/.test(stem);
      addTestFeature(vector, numeric ? `num:${stem}` : `w:${stem}`, numeric ? 1.5 : 1);
      if (!numeric && stem.length >= 4) {
        for (let i = 0; i < stem.length; i++) {
          for (let size = 3; size <= 4; size++) {
            if (i + size > stem.length) break;
            addTestFeature(vector, `c:${stem.slice(i, i + size)}`, 0.2);
          }
        }
      }
    }
  }
  let normSquared = 0;
  for (const value of vector) normSquared += value * value;
  if (normSquared === 0) {
    // Punctuation-only text still gets a valid, deterministic unit vector.
    vector[0] = 1;
    return vector;
  }
  const norm = Math.sqrt(normSquared);
  for (let i = 0; i < vector.length; i++) vector[i] = vector[i]! / norm;
  return vector;
}

export function deterministicTestEmbeddings(texts: string[]): number[][] {
  return texts.map(deterministicTestEmbedding);
}

/**
 * Embed one text or a batch of texts with the same model. The real path calls
 * bge-m3 through the Worker's AI binding; EMBEDDER=test selects the
 * deterministic test embedder instead.
 */
export async function embed(
  env: EmbeddingEnvironment,
  input: string
): Promise<number[]>;
export async function embed(
  env: EmbeddingEnvironment,
  input: string[]
): Promise<number[][]>;
export async function embed(
  env: EmbeddingEnvironment,
  input: string | string[]
): Promise<number[] | number[][]> {
  const texts = normalizeTexts(input);
  const isBatch = Array.isArray(input);
  const mode = resolveEmbedderMode(env);

  if (mode === "test") {
    const vectors = deterministicTestEmbeddings(texts);
    return isBatch ? vectors : vectors[0]!;
  }

  if (!env.AI) {
    throw new EmbeddingError(
      "AI binding is not configured. Add AI: { type: \"ai\" } to cloudflare.config.ts."
    );
  }

  let response: unknown;
  try {
    response = await env.AI.run(EMBEDDING_MODEL, {
      text: isBatch ? texts : texts[0]!,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    throw new EmbeddingError(`Workers AI embedding request failed: ${message}`);
  }

  const vectors = validateEmbeddingVectors(response, texts.length);
  return isBatch ? vectors : vectors[0]!;
}

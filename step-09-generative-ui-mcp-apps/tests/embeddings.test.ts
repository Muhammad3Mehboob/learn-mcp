import { describe, it, expect } from "vitest";
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  EmbeddingError,
  deterministicTestEmbedding,
  embed,
  resolveEmbedderMode,
  validateEmbeddingVector,
  validateEmbeddingVectors,
  type EmbeddingAi,
} from "../src/embeddings";

function vectorWithFirst(...values: number[]): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (let i = 0; i < values.length; i++) vector[i] = values[i]!;
  return vector;
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    normA += a[i]! * a[i]!;
    normB += b[i]! * b[i]!;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function fakeAi(
  handler: (
    model: string,
    input: { text: string | string[] }
  ) => unknown | Promise<unknown>
): { ai: EmbeddingAi; calls: Array<{ model: string; input: { text: string | string[] } }> } {
  const calls: Array<{ model: string; input: { text: string | string[] } }> = [];
  const ai: EmbeddingAi = {
    async run(model, input) {
      calls.push({ model, input });
      return handler(model, input);
    },
  };
  return { ai, calls };
}

describe("embed()", () => {
  it("embeds one question with bge-m3 through the AI binding", async () => {
    const { ai, calls } = fakeAi(() => ({ data: [vectorWithFirst(1)] }));
    const vector = await embed(
      { AI: ai, EMBEDDER: "workers-ai" },
      "Can I offer a discount?"
    );
    expect(deterministicVectorShape(vector)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.model).toBe(EMBEDDING_MODEL);
    expect(calls[0]!.model).toBe("@cf/baai/bge-m3");
    expect(calls[0]!.input).toEqual({ text: "Can I offer a discount?" });
  });

  it("embeds a batch and keeps one vector per input", async () => {
    const { ai, calls } = fakeAi(() => ({
      data: [vectorWithFirst(0.5), vectorWithFirst(0.25)],
    }));
    const vectors = await embed(
      { AI: ai, EMBEDDER: "workers-ai" },
      ["Rule one.", "Rule two."]
    );
    expect(vectors).toHaveLength(2);
    expect(vectors[0]![0]).toBe(0.5);
    expect(vectors[1]![0]).toBe(0.25);
    expect(calls[0]!.input).toEqual({ text: ["Rule one.", "Rule two."] });
  });

  it("accepts the query/contexts response shape as well as data", () => {
    const vectors = validateEmbeddingVectors(
      { response: [vectorWithFirst(1), vectorWithFirst(0)] },
      2
    );
    expect(vectors).toHaveLength(2);
    expect(vectors[0]![0]).toBe(1);
  });

  it("fails loudly when a vector does not have 1,024 dimensions", async () => {
    const short = new Array<number>(768).fill(0);
    const { ai } = fakeAi(() => ({ data: [short] }));
    await expect(
      embed({ AI: ai, EMBEDDER: "workers-ai" }, "too short")
    ).rejects.toThrow(/1024/);
    await expect(
      embed({ AI: ai, EMBEDDER: "workers-ai" }, "too short")
    ).rejects.toBeInstanceOf(EmbeddingError);
  });

  it("fails loudly on a vector with NaN or Infinity", async () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      const vector = vectorWithFirst(0, 0, 0);
      vector[3] = bad;
      expect(() => validateEmbeddingVector(vector)).toThrow(/non-finite/);
    }
  });

  it("fails when the model returns the wrong number of vectors", async () => {
    const { ai } = fakeAi(() => ({ data: [vectorWithFirst(1)] }));
    await expect(
      embed({ AI: ai, EMBEDDER: "workers-ai" }, ["one", "two"])
    ).rejects.toThrow(/returned 1 vector\(s\) for 2 input\(s\)/);
  });

  it("fails when the response has no vector array", async () => {
    const { ai } = fakeAi(() => ({ result: "not vectors" }));
    await expect(
      embed({ AI: ai, EMBEDDER: "workers-ai" }, "no vectors")
    ).rejects.toThrow(/did not contain a vector array/);
  });

  it("rejects empty input, empty strings and missing AI binding", async () => {
    const { ai } = fakeAi(() => ({ data: [vectorWithFirst(1)] }));
    await expect(embed({ AI: ai, EMBEDDER: "workers-ai" }, [])).rejects.toThrow(
      /at least one text/
    );
    await expect(
      embed({ AI: ai, EMBEDDER: "workers-ai" }, ["ok", "   "])
    ).rejects.toThrow(/non-empty string/);
    await expect(
      embed({ EMBEDDER: "workers-ai" }, "hello")
    ).rejects.toThrow(/AI binding is not configured/);
  });

  it("wraps a Workers AI failure with a clear embedding error", async () => {
    const ai: EmbeddingAi = {
      async run() {
        throw new Error("model unavailable");
      },
    };
    await expect(
      embed({ AI: ai, EMBEDDER: "workers-ai" }, "hello")
    ).rejects.toThrow(/Workers AI embedding request failed: model unavailable/);
  });
});

describe("deterministic test embedder", () => {
  it("produces a stable unit vector of 1,024 finite numbers", () => {
    const first = deterministicTestEmbedding("Any discount above 15 percent needs approval.");
    const second = deterministicTestEmbedding("Any discount above 15 percent needs approval.");
    expect(first).toEqual(second);
    expect(first).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(first.every((value) => Number.isFinite(value))).toBe(true);
    expect(cosine(first, first)).toBeCloseTo(1, 10);
  });

  it("gives shared words a closer match than an unrelated question", () => {
    const passage = deterministicTestEmbedding(
      "Sales representatives may offer up to 15% off standard products without approval."
    );
    const related = deterministicTestEmbedding(
      "What discount can a sales representative offer on standard products?"
    );
    const unrelated = deterministicTestEmbedding(
      "How should I keep vaccines cold during shipping?"
    );
    expect(cosine(passage, related)).toBeGreaterThan(cosine(passage, unrelated));
  });

  it("is selected by EMBEDDER=test without an AI binding", async () => {
    expect(resolveEmbedderMode({ EMBEDDER: "test" })).toBe("test");
    expect(resolveEmbedderMode({ EMBEDDER: "workers-ai" })).toBe("workers-ai");
    expect(resolveEmbedderMode({ EMBEDDER: "" })).toBe("test"); // vitest sets EMBEDDER=test
    const vectors = await embed({ EMBEDDER: "test" }, ["first rule", "second rule"]);
    expect(vectors).toHaveLength(2);
    for (const vector of vectors) {
      expect(vector).toHaveLength(EMBEDDING_DIMENSIONS);
    }
  });

  it("rejects an unknown EMBEDDER value instead of guessing a model", () => {
    expect(() => resolveEmbedderMode({ EMBEDDER: "openai" })).toThrow(
      /Unknown EMBEDDER/
    );
  });
});

function deterministicVectorShape(vector: number[]): boolean {
  return (
    vector.length === EMBEDDING_DIMENSIONS &&
    vector.every((value) => Number.isFinite(value))
  );
}

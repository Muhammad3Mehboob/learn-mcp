import { describe, it, expect, vi } from "vitest";
import { closeClientWithResponse } from "../src/db";

// Regression coverage for the /mcp client lifecycle: streaming responses keep
// the tool handler running after the handler returns, so the pg client must
// stay open until the response body is consumed or cancelled.

describe("closeClientWithResponse", () => {
  it("keeps the client open until the response body has been read", async () => {
    let closeCalls = 0;
    const close = vi.fn(async () => {
      closeCalls++;
    });
    const inner = new Response("tool result", {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });

    const wrapped = await closeClientWithResponse(inner, close);

    expect(closeCalls).toBe(0);
    expect(wrapped.status).toBe(200);
    expect(wrapped.headers.get("content-type")).toBe("text/event-stream");
    expect(await wrapped.text()).toBe("tool result");
    expect(closeCalls).toBe(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closes once when the consumer cancels the response body", async () => {
    const close = vi.fn(async () => {});
    const inner = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("partial"));
        },
      }),
      { status: 200 }
    );

    const wrapped = await closeClientWithResponse(inner, close);
    expect(close).not.toHaveBeenCalled();

    const reader = wrapped.body!.getReader();
    await reader.read();
    await reader.cancel();

    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closes immediately when the response has no body", async () => {
    const close = vi.fn(async () => {});
    const inner = new Response(null, { status: 202 });

    const wrapped = await closeClientWithResponse(inner, close);

    expect(wrapped.status).toBe(202);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closes the client and surfaces a stream error when reading fails", async () => {
    const close = vi.fn(async () => {});
    const reading = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new Error("stream failed"));
        },
      }),
      { status: 200 }
    );

    const wrapped = await closeClientWithResponse(reading, close);

    await expect(wrapped.text()).rejects.toThrow("stream failed");
    expect(close).toHaveBeenCalledTimes(1);
  });
});

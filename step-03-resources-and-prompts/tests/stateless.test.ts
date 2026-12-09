import { describe, it, expect } from "vitest";
import { exports } from "cloudflare:workers";

interface MCPResponse {
  jsonrpc: "2.0";
  id: number;
  result?: {
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
    // resources/list result
    resources?: Array<{
      uri: string;
      name: string;
      title?: string;
      description?: string;
      mimeType?: string;
    }>;
    // resources/read result
    contents?: Array<{ uri: string; mimeType?: string; text?: string }>;
  };
  error?: {
    code: number;
    message: string;
  };
}

function parseMCPResponse(body: string, contentType: string | null): MCPResponse {
  let parsed: MCPResponse | undefined;

  if (contentType?.includes("text/event-stream")) {
    const lines = body.trim().split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith("data: ")) {
        try {
          parsed = JSON.parse(trimmed.slice(6)) as MCPResponse;
          break;
        } catch {
          continue;
        }
      }
    }
    if (!parsed) {
      throw new Error(`No valid JSON in SSE response. Body:\n${body}`);
    }
  } else {
    parsed = JSON.parse(body) as MCPResponse;
  }

  return parsed;
}

async function callMCP(
  method: string,
  params: Record<string, unknown>,
  id: number
): Promise<MCPResponse> {
  const response = await exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params,
      }),
    })
  );

  const body = await response.text();
  const contentType = response.headers.get("content-type");
  return parseMCPResponse(body, contentType);
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  id: number
): Promise<MCPResponse> {
  return callMCP("tools/call", { name, arguments: args }, id);
}

describe("Notes MCP server (step-03)", () => {
  it("list_notes returns empty when no notes exist", async () => {
    const listResult = await callTool("list_notes", { limit: 10 }, 1);
    expect(listResult.error).toBeUndefined();
    expect(listResult.result?.content[0].text).toContain("No notes found");
  });

  it("create_note, get_note, list_notes, and delete_note work end-to-end", async () => {
    // Create a note
    const createResult = await callTool(
      "create_note",
      {
        title: "Test Note",
        content: "This is test content for the note.",
        category: "sales",
      },
      1
    );

    expect(createResult.error).toBeUndefined();
    expect(createResult.result?.content[0].text).toContain("Note created successfully");
    expect(createResult.result?.content[0].text).toContain("Test Note");
    expect(createResult.result?.content[0].text).toContain("(sales)");

    const createdNote = createResult.result?.structuredContent?.note as { id: string };
    expect(createdNote?.id).toBeTruthy();
    const noteId = createdNote.id;

    // Get the note by ID
    const getResult = await callTool("get_note", { id: noteId }, 2);
    expect(getResult.error).toBeUndefined();
    expect(getResult.result?.content[0].text).toContain("Test Note");
    expect(getResult.result?.content[0].text).toContain("This is test content for the note.");

    // List notes with category filter
    const listSales = await callTool("list_notes", { category: "sales", limit: 10 }, 3);
    expect(listSales.result?.content[0].text).toContain("Test Note");
    expect(listSales.result?.content[0].text).toContain(noteId);

    const listInternal = await callTool("list_notes", { category: "internal", limit: 10 }, 4);
    expect(listInternal.result?.content[0].text).toContain("No notes found");

    // Delete the note
    const deleteResult = await callTool("delete_note", { id: noteId }, 5);
    expect(deleteResult.error).toBeUndefined();
    expect(deleteResult.result?.content[0].text).toContain("deleted successfully");

    // Verify it's gone
    const getDeleted = await callTool("get_note", { id: noteId }, 6);
    expect(getDeleted.result?.isError).toBe(true);
    expect(getDeleted.result?.content[0].text).toContain("Note not found");
  });

  it("create_note rejects invalid title, content, or category", async () => {
    const emptyTitle = await callTool(
      "create_note",
      { title: "   ", content: "Valid content" },
      1
    );
    expect(emptyTitle.error || emptyTitle.result?.isError).toBeTruthy();

    const emptyContent = await callTool(
      "create_note",
      { title: "Valid Title", content: "" },
      2
    );
    expect(emptyContent.error || emptyContent.result?.isError).toBeTruthy();

    const badCategory = await callTool(
      "create_note",
      { title: "Valid Title", content: "Valid content", category: "unknown" },
      3
    );
    expect(badCategory.error || badCategory.result?.isError).toBeTruthy();
  });

  it("delete_note is idempotent", async () => {
    const createResult = await callTool(
      "create_note",
      { title: "To Delete", content: "Will be deleted" },
      1
    );
    const noteId = (createResult.result?.structuredContent?.note as { id: string }).id;

    // Delete once
    const delete1 = await callTool("delete_note", { id: noteId }, 2);
    expect(delete1.result?.content[0].text).toContain("deleted successfully");
    expect(delete1.result?.structuredContent).toEqual({ id: noteId, deleted: true });

    // Delete again (idempotent: no error, reports already deleted)
    const delete2 = await callTool("delete_note", { id: noteId }, 3);
    expect(delete2.result?.isError).toBeUndefined();
    expect(delete2.result?.content[0].text).toContain("was not found");
    expect(delete2.result?.structuredContent).toEqual({ id: noteId, deleted: false });
  });

  it("get_note with a valid UUID that does not exist returns isError true and mentions list_notes", async () => {
    const missingId = "11111111-1111-4111-8111-111111111111";
    const result = await callTool("get_note", { id: missingId }, 1);
    expect(result.result?.isError).toBe(true);
    expect(result.result?.content[0].text).toContain("Note not found");
    expect(result.result?.content[0].text).toContain("list_notes");
  });

  it("get_note rejects invalid UUID format cleanly", async () => {
    const result = await callTool("get_note", { id: "not-a-uuid" }, 1);
    expect(result.error || result.result?.isError).toBeTruthy();
  });

  it("list_notes guides the model when offset is past available notes", async () => {
    await callTool("create_note", { title: "Offset Test", content: "Body" }, 1);
    const result = await callTool("list_notes", { offset: 50, limit: 10 }, 2);
    expect(result.error).toBeUndefined();
    expect(result.result?.content[0].text).toContain("offset: 0");
  });

  it("handles 20 concurrent create_note requests without mixing responses", async () => {
    const promises = Array.from({ length: 20 }, (_, i) =>
      callTool(
        "create_note",
        {
          title: `Concurrent Note ${i}`,
          content: `Content for note ${i}`,
        },
        i + 1
      )
    );

    const results = await Promise.all(promises);

    results.forEach((result, i) => {
      expect(result.error).toBeUndefined();
      expect(result.result?.content[0].text).toContain(`Concurrent Note ${i}`);
      expect(result.result?.content[0].text).toContain(`Content for note ${i}`);
      expect(result.result?.content[0].text).not.toContain(`Concurrent Note ${(i + 1) % 20}`);
    });
  });

  it("creates a note, lists it as a resource, and reads it back over MCP", async () => {
    // Create a note through the tool
    const createResult = await callTool(
      "create_note",
      {
        title: "Resource Note",
        content: "Content exposed as a note:// resource.",
        category: "follow-up",
      },
      1
    );
    expect(createResult.error).toBeUndefined();
    const note = createResult.result?.structuredContent?.note as { id: string };
    const noteId = note.id;
    expect(noteId).toBeTruthy();

    // List resources and find the note's note:// URI
    const listResult = await callMCP("resources/list", {}, 2);
    expect(listResult.error).toBeUndefined();
    const resources = listResult.result?.resources ?? [];
    const match = resources.find((r) => r.uri === `note://${noteId}`);
    expect(match).toBeDefined();
    expect(match?.name).toBe("Resource Note");
    expect(match?.mimeType).toBe("text/plain");

    // Read the resource back and get its text
    const readResult = await callMCP("resources/read", { uri: `note://${noteId}` }, 3);
    expect(readResult.error).toBeUndefined();
    const contents = readResult.result?.contents ?? [];
    expect(contents).toHaveLength(1);
    expect(contents[0].uri).toBe(`note://${noteId}`);
    expect(contents[0].text).toBe("Content exposed as a note:// resource.");
  });
});

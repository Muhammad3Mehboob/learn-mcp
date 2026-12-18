// This file is ONLY used by `npx auth generate` to produce the D1 migration SQL.
// It creates a static Better Auth instance against an in-memory SQLite database
// so the CLI can introspect the schema. It reuses the same config function as
// the Worker (createAuthConfig) so the migration can't drift from the runtime
// config. It is never imported by the Worker.
import Database from "better-sqlite3";
import { betterAuth } from "better-auth";
import { createAuthConfig } from "./auth";

// No-op CIMD transport for schema generation (metadata fetch not needed).
function noopCimdTransport(): Promise<Response> {
  return Promise.resolve(new Response(null, { status: 204 }));
}

// In-memory SQLite for schema generation only; never used at runtime.
const db = new Database(":memory:");

export const auth = betterAuth(
  createAuthConfig(db, "generate-schema-secret", "http://localhost:3000", noopCimdTransport)
);

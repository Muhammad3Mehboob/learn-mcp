import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import type { Plugin } from "vite";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

// Read test connection strings from the git-ignored .dev.vars.test file so the
// step-13-test branch secrets never have to be pasted into chat or exported in
// the shell. An explicit environment variable still wins for each variable.
function loadTestEnvValue(name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  const envPath = resolve(__dirname, ".dev.vars.test");
  if (!existsSync(envPath)) return undefined;
  for (const rawLine of readFileSync(envPath, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    if (line.slice(0, eq).trim() !== name) continue;
    const value = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (value && !value.includes("REPLACE_WITH")) return value;
  }
  return undefined;
}

const testDatabaseUrl = loadTestEnvValue("TEST_DATABASE_URL");
const testConnectorDatabaseUrl = loadTestEnvValue("TEST_CONNECTOR_DATABASE_URL");
const testEnv: Record<string, string> = {
  // Deterministic, offline embedder for unit tests and CI: no Workers AI
  // network call and no Cloudflare login. The real model remains the default.
  EMBEDDER: "test",
};
if (testDatabaseUrl) {
  process.env.TEST_DATABASE_URL = testDatabaseUrl;
  testEnv.TEST_DATABASE_URL = testDatabaseUrl;
}
if (testConnectorDatabaseUrl) {
  process.env.TEST_CONNECTOR_DATABASE_URL = testConnectorDatabaseUrl;
  testEnv.TEST_CONNECTOR_DATABASE_URL = testConnectorDatabaseUrl;
  // The Worker declares HYPERDRIVE and HYPERDRIVE_ENTERPRISE bindings, and the
  // Vitest plugin requires a local connection string for each. Tests never call
  // Worker.fetch (they use the test pools directly), so point both at a
  // harmless local placeholder: they can never reach the dev or production
  // branch. process.env overrides any .env dev connection string.
  const placeholder =
    "postgresql://placeholder:placeholder@127.0.0.1:5432/placeholder";
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE =
    placeholder;
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE =
    placeholder;
}

// On Windows, the Workers Vitest plugin's module fallback can pass Vite an
// importer whose drive path has a leading slash (for example
// "/C:/Users/Name with spaces/..."). Relative require() calls inside
// externalized packages like pg then fail to resolve, so normalize the
// importer before Vite's resolver sees it.
function fixWindowsFallbackImporter(): Plugin {
  return {
    name: "fix-windows-fallback-importer",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (
        process.platform !== "win32" ||
        !importer ||
        !/^\/[a-zA-Z]:\//.test(importer) ||
        !source.startsWith(".")
      ) {
        return null;
      }
      return this.resolve(source, importer.slice(1), {
        ...options,
        skipSelf: true,
      });
    },
  };
}

export default defineConfig({
  test: {
    // The test branch lives on remote Neon and some import tests make many
    // sequential round trips (120 rows over three batches), so allow them time.
    testTimeout: 240000,
    hookTimeout: 120000,
    // Every test file opens its own pools to the one remote Neon branch. Twenty-eight
    // parallel workers overflow its connection limit (TLS/proxy errors), so cap them.
    maxWorkers: 4,
    globalSetup: ["./tests/globalSetup.ts"],
    env: Object.keys(testEnv).length > 0 ? testEnv : undefined,
  },
  plugins: [
    fixWindowsFallbackImporter(),
    cloudflareTest({
      config: true,
      // The AI binding is remote. Turning remote bindings off keeps tests and
      // CI local: no network to Workers AI and no Cloudflare login.
      remoteBindings: false,
    }),
  ],
  resolve: {
    alias: {
      // @better-auth/sso pulls in @xmldom/xmldom (SAML XML handling), which
      // fails under Cloudflare's Vitest plugin due to dynamic CJS requires.
      // The mock exports a sso() plugin factory of the right shape so the
      // auth config still type-checks and the migration generator can
      // introspect the schema. SSO is optional and not exercised by these
      // unit tests.
      "@better-auth/sso": resolve(__dirname, "tests/mocks/sso-mock.ts"),
    },
  },
});

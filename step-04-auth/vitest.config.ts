import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  test: {
    testTimeout: 30000,
  },
  plugins: [
    cloudflareTest({
      main: "./src/index.ts",
      miniflare: {
        kvNamespaces: ["NOTES"],
      },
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

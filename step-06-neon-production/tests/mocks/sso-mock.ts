// Mock for @better-auth/sso in the Workers test runtime.
// The real package pulls in @xmldom/xmldom (SAML XML handling) which fails
// under Cloudflare's Vitest plugin due to dynamic CJS requires. The mock
// exports a sso() plugin factory whose shape matches what Better Auth expects
// (an object with an `id` and `init` method), so the auth config still
// type-checks and the migration generator can introspect the schema.
// SSO itself is optional and not exercised by these unit tests.

export function sso() {
  return {
    id: "sso",
    version: "1.7.30",
    init: () => {},
  };
}

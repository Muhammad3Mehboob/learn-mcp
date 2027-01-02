// Mock for @better-auth/sso in the Workers test runtime.
// The real package pulls in @xmldom/xmldom (SAML XML handling) which fails
// under Cloudflare's Vitest plugin due to dynamic CJS requires. The mock
// exports a sso() plugin factory with the shape Better Auth expects and keeps
// the options so tests can assert how the server configures provisioning.
// The OIDC flow itself is exercised through unit tests of our own helpers.

export function sso(options?: Record<string, unknown>) {
  return {
    id: "sso",
    version: "1.7.30",
    init: () => {},
    options,
  };
}

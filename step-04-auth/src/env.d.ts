// Augment the auto-generated Env interface with secrets that are set via
// `wrangler secret put` (deployed) or .dev.vars (local). These are not
// bindings in wrangler.jsonc, so wrangler types does not know about them.
interface Env {
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
}

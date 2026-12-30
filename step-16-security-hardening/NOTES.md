Live URL: https://learn-mcp-step-16.mehboobmuhammad125.workers.dev/mcp

## Step 16 notes

- Deployed `learn-mcp-step-16` to Cloudflare with step-16 D1, KV, Hyperdrive (shared + enterprise), queues, workflow, and DO bindings.
- Security hardening kept: OAuth/token checks, per-tool scopes, destructive-action confirmation (sealed state), same-origin checks, DCR validation, audit logging, and tenant isolation.
- Seeded Company 1 (`kalifa nobor's Organization`, 128ce980-c7a0-4105-b37c-ffc31fc623c2) and Company 2 (`Dings's Organization`, cad9a22d-ea25-4c18-8cee-d5b74e94a2fe) with demo sales data; added `order-2099` in Company 2 and injection-test product in Company 1.

## Reflection
- I learned that MCP security means protecting the server at every layer: token audience/scope, tenant isolation, confirmations, and treating tool data as untrusted.
- The hardest part was fixing deployment/resource mismatches (Hyperdrive/DB pointing) and debugging why seeded data was not visible.
- Next I will practice reading worker logs and verifying end-to-end data flow myself before assuming the database is the problem.

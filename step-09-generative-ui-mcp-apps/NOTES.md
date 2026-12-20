Live MCP URL: https://learn-mcp-step-09.mehboobmuhammad125.workers.dev/mcp

## Step 9 evidence (MCP Apps widgets)

- Tools and widgets: `list_orders` renders OrdersTable, `get_sales_summary` renders SalesChart, and `open_order_form` opens OrderForm; the form calls `create_order` through the host on submit. Each tool also returns a short text answer for clients without widget rendering.
- Widget bundles: self-contained single-file React bundles built by `npm run build:widgets` (OrdersTable 480.02 kB, SalesChart 479.68 kB, OrderForm 486.66 kB, gzip about 138–140 kB each). No external scripts or styles; payloads are capped at 130,000 characters with a `truncated` note when rows/groups are left out.
- Theming and safety: widgets read the host theme and style variables with light/dark fallbacks, render untrusted database text only as React text nodes (no `innerHTML`), and use text labels as well as colour for statuses.
- Tool routing: descriptions say what each tool does, what it returns, and which sibling to use instead. Example prompts are in `PLAN.md` section 6.
- Tenant isolation: widgets only receive data from tools scoped to the caller's company; `create_order` re-checks the caller's membership and role on every submit. Cross-tenant tests pass.
- Verification run: `npm test` passes 24 files / 295 tests (after updating the cross-tenant resource test to ignore only the SDK's echo of the caller-supplied requested URI), `npm run typecheck` passes, `npx cf build` passes, production and dev Neon migrations are up to date, and both production Hyperdrive configs (`learn-mcp-step-09-neon` for `neondb`, `learn-mcp-step-09-enterprise` for `stockroom_enterprise`) have query caching disabled.
- Deployment: `learn-mcp-step-09` is live. `/mcp` returns 401 without a token and advertises the OAuth protected-resource metadata; `/api/auth/get-session` returns `null` and `/` returns 200.
- Client testing in Claude (web and Desktop) and ChatGPT is still to do, with `claude.png` and `chatgpt.png` saved in this folder once completed.

## What I learned

I learned how MCP Apps link a tool result to a self-contained React widget and how the widget calls another tool back through the host while staying scoped to the signed-in company.

## What was hard and how I got past it

Getting the widgets routed to the right prompts and keeping the cross-tenant tests clean was hardest; clearer tool descriptions fixed the routing, and the failing resource test was resolved by checking that the only company ID in the error was the URI I had sent.

## What I will learn next on my own

I will test the widgets in Claude and ChatGPT to compare how each host handles theming and tool callbacks, then continue with skills over MCP in step 10.

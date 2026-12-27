# Live URL 
      https://learn-mcp-step-15.mehboobmuhammad125.workers.dev/mcp

# Step 15 notes

## Events (order.created, sales.threshold_reached)

- `order.created` is emitted when `create_order` (and `submit_draft`, which creates an order) commits. The outbox row is written in the same transaction as the order insert, so a rolled-back order never produces an event.
- `sales.threshold_reached` is emitted once per company per month when month-to-date sales first reach or cross the company's configured `sales_threshold_cents` (from `company_settings`). The threshold check runs inside the same transaction, after taking a per-company lock on `company_event_counters`.
- Event IDs are deterministic (`order.created:<orderId>`, `sales.threshold_reached:<orgId>:<YYYY-MM>`). The outbox has a unique `(org_id, event_id)` constraint and inserts use `ON CONFLICT DO NOTHING`, so duplicate deliveries/retries do not create duplicate events.
- After commit, the server publishes one queue message per outbox event (`EVENTS` queue). If the send fails after commit, the outbox row remains `pending` (the durable source of truth) and is not lost; delivery/publish can be retried. Publishing is best-effort in the tool path and the failure is logged.

## Where subscriptions and threshold state live (trade-off)

**Plan (approved):** per-user `UserState` Durable Object is the source of truth for subscriptions; Neon `event_subscriber_index` is the company-scoped fan-out index (not KV). Consumer re-checks the DO subscription and current D1 membership before delivery.

**What the code does now (fixed to match plan):**
- Subscription source of truth: **per-user `UserState` DO** (`addEventSubscription` / `getEventSubscription`), named `org:<orgId>:user:<userId>` from the verified tenant.
- Fan-out index: **Neon `event_subscriber_index`** (org/event/subscription rows, RLS-forced). The queue consumer reads candidate rows from Neon, then re-checks the actual subscription in the user’s `UserState` DO and re-checks current membership/company via `resolveBackgroundTenant` before delivering.
- Threshold state: **Neon `company_event_thresholds`** (unique per org/event/month) written in the same transaction as the order + outbox row, so the “first crossing this month” decision is atomic.

**Trade-off:** per-user DO as source of truth is simple and keeps each user’s subscription with their own state, but a company-wide event needs a way to find subscribers. The Neon index solves fan-out without scanning DOs (DOs have no listing API). The index is a derived lookup table; the DO remains authoritative and the consumer re-checks it. CompanyState DO was an earlier deviation (one DO per company fan-out) and is no longer the subscription source of truth.

## Tenant isolation and delivery

- Every outbox row carries the step 7 tenant envelope (`orgId`, `userId`, `requestId`). Queue consumers re-check tenant routing/membership in D1 before acting.
- Event rows are scoped by `org_id` with forced row-level security (USING/WITH CHECK on `current_setting('app.tenant_id', true)`), and the connector role has no BYPASSRLS and no DELETE/TRUNCATE on outbox/threshold/delivery tables. `event_subscriber_index` is also RLS-forced (company-scoped index); connector has insert/update/delete for index maintenance.
- Delivery only targets subscriptions whose `orgId` matches the event's company and whose user is still a current member of that company (re-checked via `resolveBackgroundTenant` at delivery). Consumer also re-checks the per-user DO subscription (source of truth) and skips inactive/missing-secret subscriptions. No cross-company delivery.
- Webhooks: **never unsigned**. Webhook subscriptions require a per-subscription `whsec_` secret (Standard Webhooks-style base64 secret). Before activation the server verifies the URL (https/public/no private/local/redirects) and sends a signed verification POST; subscription is stored only after verification succeeds. Delivery signs each POST with HMAC-SHA256 Standard-Webhooks headers (`webhook-id`, `webhook-timestamp`, `webhook-signature`). Redirects are blocked (`fetch` `redirect: "error"`). (DNS rebinding remains a residual risk because Workers `fetch` cannot pin the resolved address; platform egress protections are defense in depth.)

## Sweep / handlers

- Cron sweep (`*/5 * * * *`) runs as service identity, enumerates tenants from D1 `tenants`, opens the tenant DB per tenant, and republishes pending outbox rows under tenant RLS transactions (`set_config` via `forTenant`). It enqueues publish messages; no end-user authority.
- MCP Events handlers implemented: `events/list`, `events/poll`, `events/subscribe`, `events/unsubscribe`. Server advertises only supported modes (poll + webhook); push is not advertised/implemented.

## Example flow: event -> model -> task/widget

Events do not run tools by themselves. They notify the client; the model (or host automation) decides what to do next.

### Flow A: `sales.threshold_reached` -> start a report task

1. A signed-in user creates an order (`create_order` / `submit_draft`). The order commits and an `order.created` outbox row is written in the same transaction.
2. The same transaction computes month-to-date sales. Because the total crossed `company_settings.sales_threshold_cents`, it also writes one `sales.threshold_reached` outbox row (once per company/month).
3. After commit, the server publishes the outbox event to the `EVENTS` queue. The consumer resolves matching same-company subscriptions and delivers the occurrence (webhook POST, or poll-available record).
4. The client receives the occurrence:
   ```json
   {
     "eventId": "sales.threshold_reached:org_123:2026-12",
     "name": "sales.threshold_reached",
     "timestamp": "2026-12-26T12:00:00Z",
     "data": { "month": "2026-12", "totalCents": 125000, "thresholdCents": 100000, "currency": "USD" }
   }
   ```
5. The model reads the small payload (enough to triage) and chooses a follow-up tool:
   - call `generate_sales_report` for the relevant range to start a background report task (task-capable; returns a task handle / progress widget in task-capable clients), or
   - call `get_sales_summary` to show the sales chart widget immediately.
6. The model reports back with the result, citing the event facts (month/total/threshold) and the tool output.

Why this is safe: the event carries only minimal, actionable data; tenant envelope is re-checked before delivery; the model still goes through normal tool auth/rate limits/tenant scoping when it acts.

### Flow B: `order.created` -> show a widget

1. `order.created` is delivered with `{ orderId, customerName, totalCents, itemCount, currency }`.
2. The model decides the user needs context and calls `list_orders` (orders table widget) or `answer_business_question` with `question="order_detail"` and the `order_id` from the event.
3. The widget/result is shown to the user; the model can summarize "new order <id> for <customer>, total <amount>" using the payload but fetches details via tools (not from the event payload).

## What to verify manually

- Create an order and confirm an `order.created` outbox row exists in `event_outbox` for the same org.
- Lower `sales_threshold_cents` (or create enough orders) and confirm one `sales.threshold_reached` outbox row per company/month.
- Confirm a rolled-back transaction leaves no outbox row.
- Confirm a subscriber in another company does not receive an event.
- Confirm webhook delivery rejects `http://`, localhost, and private IP URLs.
## Reflection

- The transactional outbox only works when event emission is inside the same DB transaction as the business write, so a rollback can never leave a published event behind.
- Tenant safety had to be re-checked at every boundary (subscription, fan-out, delivery, poll) because a captured envelope is not authority.
- Webhook delivery needs defense in depth: verify before activation, sign every POST, block unsafe URLs, and re-check admin membership before sending.

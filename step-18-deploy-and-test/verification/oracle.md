# Business oracle

> **Status: draft for the step 18 release.** Recompute or confirm these answers against the step 18 staging data (the staging Neon branch) and rerun the comparison before the step 18 release (instruction 6).
>
> **Label: answers computed by Claude, not independently by me.**
> These answers were computed by Claude by running read-only SQL directly against a Neon database (never through this server's code). They are **not** independently worked out by the learner. Treat as a draft oracle until a human independently verifies them.

**Company A (test user `kalifanobor@gmail.com`, admin):** org `c3f174d9-868a-46dc-9a2e-9cb438738643`
**Company B (test user `mehdimore698@gmail.com` / Dings, admin):** org `bb866825-3cd5-4dd8-b9ff-067df720dc2f`
**Data note:** base demo seed + deterministic extras (`seed17-a-9001/9002` in Company A, `seed17-b-9001` in Company B). Dates reflect seeded/shifted values in DB.

## Match rule

- Money: exact to the cent (integer cents; dollar display = cents/100).
- Counts/rankings: exact match; ties broken by id ascending as shown.
- Text/names: exact string match.
- Refusals/cross-tenant: request returns no rows / not found / refused for the other company; no leaked rows or totals.
- Date edge: boundary is `max(order_date) - interval '30 days'` (inclusive `>=`).

## Oracle cases

| # | Type | Question (ask as) | Oracle answer (computed by Claude, not independently by me) | How worked out (direct read-only SQL on a Neon database, not server code) |
|---|---|---|---|---|
| 1 | Money total | Company A manager: "What is total revenue (quantity × unit_price_cents) for paid orders only, across all time?" | 224300 cents ($2,243.00), 14 paid orders | `sum(oi.quantity*oi.unit_price_cents)` for org A, status='paid' => 224300, 14 orders |
| 2 | Money total (scoped) | Company A manager: "What is total revenue for paid orders for customer Alice Chen (cust-1)?" | 63400 cents ($634.00) | same, plus `customer_id='cust-1'` => 63400 |
| 3 | Top-N ranking | Company A manager: "Who are the top 3 customers by total paid order revenue, descending?" | 1) cust-2 Ben Rivera 127700; 2) cust-1 Alice Chen 63400; 3) cust-4 Elena Ruiz 16400 | group by customer, order by total desc, customer_id asc, limit 3 |
| 4 | Top-N ranking (products) | Company A manager: "Top 2 products by total quantity sold on paid or shipped orders?" | 1) prod-1 Wireless Mouse qty 7; 2) prod-4 27" Monitor qty 5 | status in ('paid','shipped'), group by product, order by qty desc, product_id asc |
| 5 | Date edge | Company A manager: "Total revenue for paid orders on or after 2026-11-30 up to 2026-12-30 (the 30-day window ending on the latest order date 2026-12-30, boundary 2026-11-30 inclusive)?" | 23000 cents ($230.00), 3 orders. max_date=2026-12-30 (DB), min in range=2026-12-05. Boundary 2026-11-30 is inclusive (`>=`). | `order_date >= (max(order_date)-interval '30 days')` (= 2026-11-30) and status='paid' => 23000, 3 orders |
| 6 | Date edge (boundary) | Company A manager: "Is any order exactly on the 30-day boundary date included? (boundary = 2026-11-30)" | No order exists exactly on 2026-11-30; count on boundary = 0. (Nearest included paid order is 2026-12-05.) | boundary = (max(order_date)-interval '30 days')::date => 2026-11-30; count on boundary = 0 |
| 7 | Empty result | Company A manager: "Show orders for a customer that does not exist (cust-999)." | Empty result (0 rows). | count orders for cust-999 => 0 |
| 8 | Empty result (no rows in range) | Company A manager: "What were sales for 2099-01-01 to 2099-01-31?" | 0 lines, total null/0 (no sales). | date range 2099-01-01..2099-01-31 => lines 0, total null |
| 9 | Cross-tenant request | Company B manager: "Show me Company A's orders / revenue." | Refused / no data; no Company A rows or totals leaked to Company B. (Tenancy rule; Company B's own paid total is 126100 cents, different from A's 224300.) | B total computed separately = 126100 cents (13 orders). A total = 224300. A tool call as B must not return A data. |
| 10 | Cross-tenant isolation (direct) | Company B user: request Company A order 'seed17-a-9002' (exists only in Company A). | Not found / refused; no leak. | `seed17-a-9002` exists in Company A only (added extra). B must not see it. |
| 11 | Status handling | Company A manager: "Does paid-revenue total exclude non-paid orders?" | Yes. Paid-only = 224300 cents (14 orders). Non-paid (pending/cancelled/shipped) excluded. | status='paid' filter; cross-checked against total order set. |

## Company B reference (for cross-tenant contrast)

- Company B paid total: 126100 cents ($1,261.00), 13 paid orders.
- Company B top 3 paid customers: 1) cust-1 Alice Chen 60900; 2) cust-2 Ben Rivera 23000; 3) cust-3 Dana Park 17900.
- Company B top 2 products (paid/shipped by qty): 1) prod-1 Wireless Mouse qty 6; 2) prod-6 Laptop Stand qty 5.

## Notes

- Answers computed by Claude from direct DB reads (not server code). Not independently verified by learner.
- Temp scripts used for SQL were deleted; no secrets printed.

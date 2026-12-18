ID: 15
TITLE: verify unique cross-company order isolation
STAGE: general
DATE_ISO: 2026-12-18
SURFACE: agent
MODEL: hy4-flash-free (provider: opencode)
FEATURE: step-07-multi-tenancy
BRANCH: main
USER: Muhammad Mehboob (kalifanobor@gmail.com)
COMMAND: Compare order 1009 in both databases and add a Ben-only order
LABELS: ["step-07", "isolation", "orders", "neon", "verification"]
LINKS:
  SPEC: step-07-multi-tenancy/README.md (instruction 8)
  TICKET: null
  ADR: step-07-multi-tenancy/TENANCY.md
  PR: null
FILES_YAML:
  - step-07-multi-tenancy/temp-order-check.ts (created and deleted after use)
TESTS_YAML:
  - read-only comparison of order-1009 in both tenant databases
  - insert of order-zz-ben-only-9001 into stockroom_enterprise only
  - read-only verification across both databases
  - npm run check:tenants (20 orders shared, 21 dedicated)
PROMPT_TEXT:
My cross-company order check was inconclusive: I asked Alice's Claude for order 1009 and an order came back, but both companies were seeded from the same demo data, so the same order numbers may exist in both. Please check without printing any secret:

1. Read-only: show whether order number 1009 exists in BOTH databases (shared neondb for Alice's org, stockroom_enterprise for Ben's org) and whether the customer, amount and date are identical. Tell me clearly whether what Alice saw was her own company's row.
2. Make the test meaningful: insert one clearly unique order only in Ben's company (distinct number and a distinct customer name, such as "ZZ Ben Only Ltd") in the dedicated database, using the owner URL from the git-ignored .env.tenants. Give me its order ID.
3. Confirm with read-only queries that this order does not exist in Alice's org or the shared database.
4. Give me the exact prompt to run as Alice in Claude (ask for that unique order) and what a correct refusal looks like. Also tell me if the tool returned any sign of another company's data.
Do not commit or push.

RESPONSE_TEXT:
Read-only owner queries showed order-1009 exists for both orgs with identical customer Alice Chen, email alice@example.com, total 14900 cents and date 2026-09-04, so the response alone cannot identify ownership, but Alice's token is scoped to her org and RLS serves her own row. Inserted order-zz-ben-only-9001 with customer ZZ Ben Only Ltd into Ben's org in stockroom_enterprise only, with a single 9999-cent item dated 2026-12-18. Read-only verification found no order, customer or flat_sales row for it in HYPERDRIVE/neondb and none for Alice's org, and confirmed the row exists only in HYPERDRIVE_ENTERPRISE/stockroom_enterprise for Ben. check:tenants showed 20 orders for Alice's org/shared and 21 for Ben's org/dedicated. Provided the exact Claude prompt and the expected no-rows refusal. No secret or connection string was printed; temporary helper deleted. Nothing committed or pushed.

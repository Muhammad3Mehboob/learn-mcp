-- Step 11: link an order to the draft that submitted it.
--
-- The user's draft lives in their UserState Durable Object; the order lives
-- here in Neon. If the object records the draft as "submitted" before the
-- order commits (or loses that record), a retry must not create a second
-- order. Storing the draft's ID on the order row in the same transaction as
-- the order makes that possible: submit_draft looks the order up by
-- (org_id, draft_id) before creating anything.
--
-- The ID is unique within a company, not globally: draft IDs are random
-- UUIDs, and a partial unique index on (org_id, draft_id) keeps the lookup
-- fast and makes a duplicate submission impossible at the database too.
-- Orders created by the create_order tool have no draft_id (NULL), and
-- multiple NULLs are allowed.

alter table orders add column if not exists draft_id text;

create unique index if not exists orders_org_draft_id_unique
  on orders (org_id, draft_id)
  where draft_id is not null;

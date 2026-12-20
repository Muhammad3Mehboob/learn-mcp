-- ============================================================================
-- Migration 0009: Search by meaning with pgvector
-- ============================================================================
-- Policy documents are split into one passage per numbered rule. Each passage
-- keeps the document it came from and the 1-based physical source line number,
-- so a search result can cite "documentId line N".
--
-- Every row carries org_id, including both sides of the policy_passages foreign
-- key, so a passage can never belong to one company and point at another
-- company's document. Forced RLS uses the same transaction-local
-- `app.tenant_id` as every other business table.
--
-- Product descriptions are short plain sentences written for the demo company.
-- description_embedding uses the same 1,024-dimension model as passages and
-- questions (bge-m3 on Workers AI). The migration does not create an HNSW index:
-- the tables are small, and the exact scan is measured before an index is added.
-- ============================================================================

create extension if not exists vector;

create table if not exists public.policy_documents (
  org_id text not null,
  document_id text not null,
  title text not null,
  updated_at timestamptz not null default now(),
  primary key (org_id, document_id)
);

create table if not exists public.policy_passages (
  org_id text not null,
  document_id text not null,
  line integer not null check (line >= 1),
  content text not null check (length(content) > 0),
  embedding vector(1024) not null,
  primary key (org_id, document_id, line),
  foreign key (org_id, document_id)
    references public.policy_documents (org_id, document_id)
    on delete cascade
);

-- The description is nullable because only the demo products get a sentence in
-- this migration. The embedding stays null until the embed script or the
-- add_policy_document path fills it.
alter table public.products add column if not exists description text;
alter table public.products add column if not exists description_embedding vector(1024);

-- One plain sentence per sample product, written here rather than generated at
-- runtime, so every company seeded from the demo catalogue gets the same
-- searchable product descriptions. Products created later can have their own.
update public.products as p
set description = v.description
from (values
  ('prod-1',  'A wireless mouse for everyday office work.'),
  ('prod-2',  'A mechanical keyboard with tactile keys for typing-heavy work.'),
  ('prod-3',  'A mechanical keyboard and a laptop stand for a comfortable desk setup.'),
  ('prod-4',  'A 27-inch monitor for spacious desktop viewing.'),
  ('prod-5',  'A 1080p webcam for video calls and remote meetings.'),
  ('prod-6',  'A laptop stand that raises a notebook to a comfortable viewing height.'),
  ('prod-7',  'A USB-C hub that adds ports for monitors, storage and accessories.'),
  ('prod-8',  'Noise-cancelling headphones for focused listening in busy spaces.'),
  ('prod-9',  'A desk lamp for focused light while working.'),
  ('prod-10', 'An ergonomic chair with adjustable support for long work sessions.'),
  ('prod-10,prod-11', 'An ergonomic chair and a height-adjustable standing desk for a flexible workstation.')
) as v(product_id, description)
where p.product_id = v.product_id;

-- Forced RLS, exactly like the business tables in 0007 and settings in 0008.
alter table public.policy_documents enable row level security;
alter table public.policy_documents force row level security;
drop policy if exists tenant_isolation on public.policy_documents;
create policy tenant_isolation on public.policy_documents
  for all
  to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table public.policy_passages enable row level security;
alter table public.policy_passages force row level security;
drop policy if exists tenant_isolation on public.policy_passages;
create policy tenant_isolation on public.policy_passages
  for all
  to public
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- Search reads both tables. add_policy_document replaces one document and its
-- passages in a tenant transaction, so the connector needs those writes too.
-- products stays read-only for the connector; the embed script uses the owner.
revoke all privileges on table public.policy_documents, public.policy_passages
  from public, learn_mcp_connector;
grant select, insert, update, delete on table
  public.policy_documents,
  public.policy_passages
to learn_mcp_connector;

-- The vector type and its operator functions were created after 0006 revoked
-- function execution by default. Grant only the extension's own functions, not
-- every function in the schema.
grant usage on type vector to learn_mcp_connector;

do $$
declare
  fn record;
begin
  for fn in
    select p.oid::regprocedure as signature
    from pg_proc p
    join pg_depend d
      on d.classid = 'pg_proc'::regclass
     and d.objid = p.oid
     and d.refclassid = 'pg_extension'::regclass
     and d.deptype = 'e'
    join pg_extension e on e.oid = d.refobjid
    where e.extname = 'vector'
      and p.prokind = 'f'
  loop
    execute format(
      'grant execute on function %s to learn_mcp_connector',
      fn.signature
    );
  end loop;
end
$$;

-- RLS does not cover TRUNCATE, so remove it from PUBLIC, the connector and the
-- owning role on both new tables.
do $$
begin
  execute format(
    'revoke truncate on table public.policy_documents, public.policy_passages from public, learn_mcp_connector, %I',
    current_user
  );
end
$$;

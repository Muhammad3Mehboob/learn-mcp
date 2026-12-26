-- ============================================================================
-- Migration 0005: Third Normal Form (3NF) — final schema
-- ============================================================================
-- Rule: no transitive dependencies — non-key columns must not depend on other
-- non-key columns; they depend only on the key.
--
-- Columns that break 3NF in products_2nf:
--   category depends on product_id, not on the key alone in a way that
--   isolates it; moving categories to their own table removes the transitive
--   dependency product_id -> category -> (category attributes).
--
-- This migration creates the final five tables plus a categories table, copies
-- data across, then drops the intermediate 1NF/2NF tables. The live schema
-- ends with: customers, categories, products, orders, order_items — plus the
-- teaching table staging.flat_sales which is kept for compare_designs.
--
-- line_total_cents is deliberately NOT stored (derived data breaks 3NF).
-- Queries compute quantity * unit_price_cents on the fly.
-- ============================================================================

create table if not exists categories (
  org_id text not null,
  category_id text not null,
  name text not null,
  primary key (org_id, category_id)
);

create table if not exists customers (
  org_id text not null,
  customer_id text not null,
  name text not null,
  email text not null,
  city text not null,
  primary key (org_id, customer_id)
);

create table if not exists products (
  org_id text not null,
  product_id text not null,
  category_id text not null,
  name text not null,
  sku text not null,
  price_cents integer not null check (price_cents >= 0),
  primary key (org_id, product_id),
  foreign key (org_id, category_id) references categories (org_id, category_id),
  unique (org_id, sku)
);

create table if not exists orders (
  org_id text not null,
  order_id text not null,
  order_date date not null,
  status text not null check (status in ('pending', 'paid', 'shipped', 'cancelled')),
  customer_id text not null,
  primary key (org_id, order_id),
  foreign key (org_id, customer_id) references customers (org_id, customer_id)
);

create table if not exists order_items (
  org_id text not null,
  order_id text not null,
  product_id text not null,
  quantity integer not null check (quantity > 0),
  unit_price_cents integer not null check (unit_price_cents >= 0),
  primary key (org_id, order_id, product_id),
  foreign key (org_id, order_id) references orders (org_id, order_id),
  foreign key (org_id, product_id) references products (org_id, product_id)
);

-- Copy 2NF data into final tables, mapping categories to category rows.
-- Uses ON CONFLICT DO NOTHING so re-running against an already-migrated
-- database is safe.
insert into categories (org_id, category_id, name)
select distinct org_id, category, category
from products_2nf
on conflict (org_id, category_id) do nothing;

insert into customers (org_id, customer_id, name, email, city)
select org_id, customer_id, name, email, city
from customers_2nf
on conflict (org_id, customer_id) do nothing;

insert into products (org_id, product_id, category_id, name, sku, price_cents)
select p.org_id, p.product_id, c.category_id, p.name, p.sku, p.price_cents
from products_2nf p
join categories c on c.org_id = p.org_id and c.name = p.category
on conflict (org_id, product_id) do nothing;

insert into orders (org_id, order_id, order_date, status, customer_id)
select org_id, order_id, order_date, status, customer_id
from orders_2nf
on conflict (org_id, order_id) do nothing;

insert into order_items (org_id, order_id, product_id, quantity, unit_price_cents)
select oi.org_id, oi.order_id, p.product_id, oi.quantity, oi.unit_price_cents
from order_items_2nf oi
join products p on p.org_id = oi.org_id and p.sku = (
  select sku from products_2nf where org_id = oi.org_id and product_id = oi.product_id
)
on conflict (org_id, order_id, product_id) do nothing;

-- Drop intermediate 1NF/2NF tables — only final tables + staging.flat_sales remain.
drop table if exists order_items_2nf;
drop table if exists orders_2nf;
drop table if exists products_2nf;
drop table if exists customers_2nf;
drop table if exists order_items_1nf;
drop table if exists orders_1nf;

-- ============================================================================
-- Migration 0003: First Normal Form (1NF)
-- ============================================================================
-- Rule: every column must hold atomic values — no repeating groups, no
-- multiple values in one cell, one row per fact.
--
-- Columns that break 1NF in staging.flat_sales:
--   None at the row level (each row is one order line), but customer and
--   product facts are repeated across many rows. The repeating-group smell is
--   the multi-product cell pattern in the original spreadsheet; here we model
--   it by splitting each order's lines into separate rows.
--
-- This migration creates orders_1nf and order_items_1nf. They are intermediate
-- and are dropped by migration 0005.
-- ============================================================================

create table if not exists orders_1nf (
  org_id text not null,
  order_id text not null,
  order_date date not null,
  status text not null check (status in ('pending', 'paid', 'shipped', 'cancelled')),
  customer_id text not null,
  customer_name text not null,
  customer_email text not null,
  customer_city text not null,
  primary key (org_id, order_id)
);

create table if not exists order_items_1nf (
  org_id text not null,
  order_id text not null,
  product_id text not null,
  product_name text not null,
  product_category text not null,
  product_sku text not null,
  unit_price_cents integer not null check (unit_price_cents >= 0),
  quantity integer not null check (quantity > 0),
  primary key (org_id, order_id, product_id),
  foreign key (org_id, order_id) references orders_1nf (org_id, order_id)
);

-- Populate 1NF tables from staging.flat_sales (dedup orders, explode lines).
insert into orders_1nf (org_id, order_id, order_date, status, customer_id, customer_name, customer_email, customer_city)
select distinct org_id, order_id, order_date, status, customer_id, customer_name, customer_email, customer_city
from staging.flat_sales
on conflict (org_id, order_id) do nothing;

insert into order_items_1nf (org_id, order_id, product_id, product_name, product_category, product_sku, unit_price_cents, quantity)
select org_id, order_id, product_id, product_name, product_category, product_sku, unit_price_cents, quantity
from staging.flat_sales
on conflict (org_id, order_id, product_id) do nothing;

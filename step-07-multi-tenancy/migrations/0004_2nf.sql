-- ============================================================================
-- Migration 0004: Second Normal Form (2NF)
-- ============================================================================
-- Rule: every non-key column must depend on the whole composite key, not on
-- part of it.
--
-- Columns that break 2NF in orders_1nf / order_items_1nf:
--   orders_1nf: customer_name, customer_email, customer_city depend only on
--               customer_id (part of the (org_id, order_id) key through the
--               order, but really only on the customer).
--   order_items_1nf: product_name, product_category, product_sku,
--                    unit_price_cents depend only on product_id (part of the
--                    (org_id, order_id, product_id) key).
--
-- This migration extracts customers_2nf, products_2nf, and keeps orders_2nf
-- and order_items_2nf referencing them via foreign keys that include org_id.
-- Intermediate tables are dropped by migration 0005.
-- ============================================================================

create table if not exists customers_2nf (
  org_id text not null,
  customer_id text not null,
  name text not null,
  email text not null,
  city text not null,
  primary key (org_id, customer_id)
);

create table if not exists products_2nf (
  org_id text not null,
  product_id text not null,
  name text not null,
  category text not null,
  sku text not null,
  price_cents integer not null check (price_cents >= 0),
  primary key (org_id, product_id),
  unique (org_id, sku)
);

create table if not exists orders_2nf (
  org_id text not null,
  order_id text not null,
  order_date date not null,
  status text not null check (status in ('pending', 'paid', 'shipped', 'cancelled')),
  customer_id text not null,
  primary key (org_id, order_id),
  foreign key (org_id, customer_id) references customers_2nf (org_id, customer_id)
);

create table if not exists order_items_2nf (
  org_id text not null,
  order_id text not null,
  product_id text not null,
  quantity integer not null check (quantity > 0),
  unit_price_cents integer not null check (unit_price_cents >= 0),
  primary key (org_id, order_id, product_id),
  foreign key (org_id, order_id) references orders_2nf (org_id, order_id),
  foreign key (org_id, product_id) references products_2nf (org_id, product_id)
);

-- Populate 2NF tables from 1NF tables.
insert into customers_2nf (org_id, customer_id, name, email, city)
select distinct org_id, customer_id, customer_name, customer_email, customer_city
from orders_1nf
on conflict (org_id, customer_id) do nothing;

insert into products_2nf (org_id, product_id, name, category, sku, price_cents)
select distinct org_id, product_id, product_name, product_category, product_sku, unit_price_cents
from order_items_1nf
on conflict (org_id, product_id) do nothing;

insert into orders_2nf (org_id, order_id, order_date, status, customer_id)
select org_id, order_id, order_date, status, customer_id
from orders_1nf
on conflict (org_id, order_id) do nothing;

insert into order_items_2nf (org_id, order_id, product_id, quantity, unit_price_cents)
select org_id, order_id, product_id, quantity, unit_price_cents
from order_items_1nf
on conflict (org_id, order_id, product_id) do nothing;

-- ============================================================================
-- Migration 0002: staging.flat_sales — denormalized "one row per order line"
-- ============================================================================
-- This is the messy spreadsheet the customer handed us. Every attribute is
-- repeated on every row: customer name/email/city and product name/category/price
-- appear once per order line. A few rows pack several products into one cell
-- (denormalized repeating group) to show why 1NF matters.
--
-- Dates are relative to CURRENT_DATE so the data always covers the last 12
-- months no matter when this migration runs. The seed script shifts them again
-- relative to the day it runs.
-- ============================================================================

create schema if not exists staging;

create table if not exists staging.flat_sales (
  org_id text not null,
  order_id text not null,
  order_date date not null,
  status text not null check (status in ('pending', 'paid', 'shipped', 'cancelled')),
  customer_id text not null,
  customer_name text not null,
  customer_email text not null,
  customer_city text not null,
  product_id text not null,
  product_name text not null,
  product_category text not null,
  product_sku text not null,
  unit_price_cents integer not null check (unit_price_cents >= 0),
  quantity integer not null check (quantity > 0)
);

-- Demo company data: one year of sales for org 'demo-org'. Dates computed
-- relative to CURRENT_DATE so "last 12 months" queries return data immediately.
insert into staging.flat_sales (
  org_id, order_id, order_date, status,
  customer_id, customer_name, customer_email, customer_city,
  product_id, product_name, product_category, product_sku, unit_price_cents, quantity
) values
  ('demo-org', 'order-1001', CURRENT_DATE - interval '5 days',  'paid',
   'cust-1',  'Alice Chen',      'alice@example.com',   'Seattle',
   'prod-1',  'Wireless Mouse',  'Accessories', 'SKU-MOUSE-01', 2500, 2),
  ('demo-org', 'order-1001', CURRENT_DATE - interval '5 days',  'paid',
   'cust-1',  'Alice Chen',      'alice@example.com',   'Seattle',
   'prod-3',  'USB-C Cable',     'Accessories', 'SKU-CABLE-03', 1200, 1),
  ('demo-org', 'order-1002', CURRENT_DATE - interval '12 days', 'paid',
   'cust-2',  'Ben Rivera',      'ben@example.com',     'Austin',
   'prod-3',  'Mechanical Keyboard, Laptop Stand', 'Accessories, Furniture', 'SKU-KBD-03, SKU-STAND-03', 8900, 1),
  ('demo-org', 'order-1003', CURRENT_DATE - interval '20 days', 'shipped',
   'cust-3',  'Dana Park',       'dana@example.com',    'Portland',
   'prod-4',  '27" Monitor',     'Displays', 'SKU-MON-04', 34900, 1),
  ('demo-org', 'order-1004', CURRENT_DATE - interval '30 days', 'paid',
   'cust-1',  'Alice Chen',      'alice@example.com',   'Seattle',
   'prod-5',  'Webcam 1080p',    'Accessories', 'SKU-CAM-05', 7900, 1),
  ('demo-org', 'order-1005', CURRENT_DATE - interval '45 days', 'pending',
   'cust-4',  'Elena Ruiz',      'elena@example.com',   'Denver',
   'prod-1',  'Wireless Mouse',  'Accessories', 'SKU-MOUSE-01', 2500, 3),
  ('demo-org', 'order-1006', CURRENT_DATE - interval '60 days', 'paid',
   'cust-2',  'Ben Rivera',      'ben@example.com',     'Austin',
   'prod-6',  'Laptop Stand',    'Furniture', 'SKU-STAND-06', 4500, 1),
  ('demo-org', 'order-1007', CURRENT_DATE - interval '75 days', 'shipped',
   'cust-5',  'Farah Mirza',     'farah@example.com',   'Chicago',
   'prod-7',  'USB-C Hub',       'Accessories', 'SKU-HUB-07', 5200, 2),
  ('demo-org', 'order-1008', CURRENT_DATE - interval '90 days', 'cancelled',
   'cust-3',  'Dana Park',       'dana@example.com',    'Portland',
   'prod-2',  'Mechanical Keyboard', 'Accessories', 'SKU-KBD-02', 8900, 1),
  ('demo-org', 'order-1009', CURRENT_DATE - interval '110 days', 'paid',
   'cust-1',  'Alice Chen',      'alice@example.com',   'Seattle',
   'prod-8',  'Noise Headphones','Audio', 'SKU-HP-08', 14900, 1),
  ('demo-org', 'order-1010', CURRENT_DATE - interval '130 days', 'paid',
   'cust-4',  'Elena Ruiz',      'elena@example.com',   'Denver',
   'prod-9',  'Desk Lamp',       'Furniture', 'SKU-LAMP-09', 3200, 2),
  ('demo-org', 'order-1011', CURRENT_DATE - interval '150 days', 'shipped',
   'cust-2',  'Ben Rivera',      'ben@example.com',     'Austin',
   'prod-4',  '27" Monitor',     'Displays', 'SKU-MON-04', 34900, 1),
  ('demo-org', 'order-1012', CURRENT_DATE - interval '180 days', 'paid',
   'cust-5',  'Farah Mirza',     'farah@example.com',   'Chicago',
   'prod-5',  'Webcam 1080p',    'Accessories', 'SKU-CAM-05', 7900, 1),
  ('demo-org', 'order-1013', CURRENT_DATE - interval '210 days', 'pending',
   'cust-3',  'Dana Park',       'dana@example.com',    'Portland',
   'prod-10,prod-11', 'Ergo Chair, Standing Desk', 'Furniture, Furniture', 'SKU-CHAIR-10, SKU-DESK-11', 22900, 1),
  ('demo-org', 'order-1014', CURRENT_DATE - interval '240 days', 'paid',
   'cust-1',  'Alice Chen',      'alice@example.com',   'Seattle',
   'prod-6',  'Laptop Stand',    'Furniture', 'SKU-STAND-06', 4500, 2),
  ('demo-org', 'order-1015', CURRENT_DATE - interval '270 days', 'shipped',
   'cust-4',  'Elena Ruiz',      'elena@example.com',   'Denver',
   'prod-7',  'USB-C Hub',       'Accessories', 'SKU-HUB-07', 5200, 1),
  ('demo-org', 'order-1016', CURRENT_DATE - interval '300 days', 'cancelled',
   'cust-5',  'Farah Mirza',     'farah@example.com',   'Chicago',
   'prod-8',  'Noise Headphones','Audio', 'SKU-HP-08', 14900, 1),
  ('demo-org', 'order-1017', CURRENT_DATE - interval '330 days', 'paid',
   'cust-2',  'Ben Rivera',      'ben@example.com',     'Austin',
   'prod-9',  'Desk Lamp',       'Furniture', 'SKU-LAMP-09', 3200, 3),
  ('demo-org', 'order-1018', CURRENT_DATE - interval '350 days', 'paid',
   'cust-1',  'Alice Chen',      'alice@example.com',   'Seattle',
   'prod-10', 'Ergo Chair',      'Furniture', 'SKU-CHAIR-10', 22900, 1),
  ('demo-org', 'order-1019', CURRENT_DATE - interval '360 days', 'paid',
   'cust-3',  'Dana Park',       'dana@example.com',    'Portland',
   'prod-2',  'Mechanical Keyboard', 'Accessories', 'SKU-KBD-02', 8900, 1),
  ('demo-org', 'order-1020', CURRENT_DATE - interval '365 days', 'paid',
   'cust-4',  'Elena Ruiz',      'elena@example.com',   'Denver',
   'prod-1',  'Wireless Mouse',  'Accessories', 'SKU-MOUSE-01', 2500, 4)
on conflict do nothing;

-- Anomaly queries (shown as comments; they demonstrate why normalization matters):
--
-- Update anomaly: change Alice Chen's city in one row only:
--   UPDATE staging.flat_sales SET customer_city = 'Bellevue'
--   WHERE customer_name = 'Alice Chen' AND order_id = 'order-1001';
--   Now Alice appears in both Seattle and Bellevue — contradictory facts.
--
-- Insert anomaly: cannot add a new product (e.g. 'prod-11') without an order:
--   There is no place to store product info except on an order line.
--
-- Delete anomaly: delete the last order for 'cust-5' (order-1016):
--   DELETE FROM staging.flat_sales WHERE order_id = 'order-1016';
--   Farah Mirza's name, email, and city disappear with it.

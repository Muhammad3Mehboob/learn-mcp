// Seed CLI: copies the demo company's sales data into the caller's own
// organization. Run with:
//
//   npm run seed -- <org-id>
//
// where <org-id> is looked up from your step-17 D1 database
// (learn-mcp-step-17-auth) after you've signed in to the step-17 Worker once.
//
// Reads both the normalized tables and staging.flat_sales from the 'demo-org'
// rows, rewrites org_id to the target org, shifts all dates relative to the day
// the seed runs (so "last 12 months" queries always return data), and inserts
// into the caller's company. Never exposed as an MCP tool; step-7 tools are
// read-only.
import { Pool } from "pg";
import { safeErrorCode } from "./migrations";

const DEMO_ORG = "demo-org";

async function main() {
  const targetOrg = process.argv[2];
  if (!targetOrg) {
    console.error("Usage: npm run seed -- <org-id>");
    process.exit(1);
  }

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error("DATABASE_URL is not set. Set it in .dev.vars or your shell.");
    process.exit(1);
  }

  const pool = new Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 5000,
  });
  pool.on("error", () => {
    // Never log the raw driver error: it can contain connection details.
  });
  try {
    // Verify demo data exists.
    const demoCheck = await pool.query(
      "select count(*) as n from customers where org_id = $1",
      [DEMO_ORG]
    );
    if (Number(demoCheck.rows[0].n) === 0) {
      console.error(`No demo data found for org '${DEMO_ORG}'. Run migrations first.`);
      process.exit(1);
    }

    // Date shift: align the demo data's latest order_date to today so the data
    // always covers the last 12 months relative to the day the seed runs.
    const shiftRes = await pool.query(
      `select max(order_date) as max_date from orders where org_id = $1`,
      [DEMO_ORG]
    );
    const maxDate = shiftRes.rows[0].max_date as Date | null;
    let shiftDays = 0;
    if (maxDate) {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const max = new Date(maxDate);
      max.setHours(0, 0, 0, 0);
      shiftDays = Math.round((today.getTime() - max.getTime()) / 86400000);
    }

    const client = await pool.connect();
    try {
      await client.query("begin");

      // categories
      await client.query(
        `insert into categories (org_id, category_id, name)
         select $1, category_id, name from categories where org_id = $2
         on conflict (org_id, category_id) do nothing`,
        [targetOrg, DEMO_ORG]
      );

      // customers
      await client.query(
        `insert into customers (org_id, customer_id, name, email, city)
         select $1, customer_id, name, email, city from customers where org_id = $2
         on conflict (org_id, customer_id) do nothing`,
        [targetOrg, DEMO_ORG]
      );

      // products
      await client.query(
        `insert into products (org_id, product_id, category_id, name, sku, price_cents)
         select $1, product_id, category_id, name, sku, price_cents
         from products where org_id = $2
         on conflict (org_id, product_id) do nothing`,
        [targetOrg, DEMO_ORG]
      );

      // orders with shifted dates
      if (shiftDays !== 0) {
        await client.query(
          `insert into orders (org_id, order_id, order_date, status, customer_id)
           select $1, order_id, order_date + ($2 || ' days')::interval, status, customer_id
           from orders where org_id = $3
           on conflict (org_id, order_id) do nothing`,
          [targetOrg, shiftDays, DEMO_ORG]
        );
      } else {
        await client.query(
          `insert into orders (org_id, order_id, order_date, status, customer_id)
           select $1, order_id, order_date, status, customer_id
           from orders where org_id = $2
           on conflict (org_id, order_id) do nothing`,
          [targetOrg, DEMO_ORG]
        );
      }

      // order_items
      await client.query(
        `insert into order_items (org_id, order_id, product_id, quantity, unit_price_cents)
         select $1, order_id, product_id, quantity, unit_price_cents
         from order_items where org_id = $2
         on conflict (org_id, order_id, product_id) do nothing`,
        [targetOrg, DEMO_ORG]
      );

      // staging.flat_sales with shifted dates. Guarded so reruns don't
      // duplicate rows for an org that was already seeded.
      if (shiftDays !== 0) {
        await client.query(
          `insert into staging.flat_sales
           (org_id, order_id, order_date, status, customer_id, customer_name,
            customer_email, customer_city, product_id, product_name,
            product_category, product_sku, unit_price_cents, quantity)
           select $1, order_id, order_date + ($2 || ' days')::interval, status,
                  customer_id, customer_name, customer_email, customer_city,
                  product_id, product_name, product_category, product_sku,
                  unit_price_cents, quantity
           from staging.flat_sales
           where org_id = $3
             and not exists (
               select 1 from staging.flat_sales where org_id = $1 limit 1
             )`,
          [targetOrg, shiftDays, DEMO_ORG]
        );
      } else {
        await client.query(
          `insert into staging.flat_sales
           (org_id, order_id, order_date, status, customer_id, customer_name,
            customer_email, customer_city, product_id, product_name,
            product_category, product_sku, unit_price_cents, quantity)
           select $1, order_id, order_date, status, customer_id, customer_name,
                  customer_email, customer_city, product_id, product_name,
                  product_category, product_sku, unit_price_cents, quantity
           from staging.flat_sales
           where org_id = $2
             and not exists (
               select 1 from staging.flat_sales where org_id = $1 limit 1
             )`,
          [targetOrg, DEMO_ORG]
        );
      }

      await client.query("commit");
      console.log(`Seeded demo data into org '${targetOrg}'` + (shiftDays ? ` (dates shifted by ${shiftDays} day(s))` : ""));
    } catch (err) {
      await client.query("rollback").catch(() => {});
      console.error(`seed failed (${safeErrorCode(err)})`);
      process.exit(1);
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(`seed failed (${safeErrorCode(err)})`);
  process.exit(1);
});

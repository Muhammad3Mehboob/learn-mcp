import * as React from "react";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@modelcontextprotocol/ext-apps/app-with-deps";
import {
  formatTotalCents,
  parseOrdersResult,
  type OrderRow,
  type OrdersData,
} from "./orders-data";
import { applyHostContext } from "./host";
import "./base.css";
import "./orders-table.css";

type WidgetState =
  | { kind: "loading" }
  | { kind: "ready"; data: OrdersData }
  | { kind: "error"; message: string };

function statusClass(status: string): string {
  switch (status.trim().toLowerCase()) {
    case "paid":
    case "delivered":
    case "completed":
      return "status status--good";
    case "shipped":
      return "status status--info";
    case "pending":
    case "processing":
      return "status status--pending";
    case "cancelled":
    case "canceled":
    case "refunded":
      return "status status--bad";
    default:
      return "status";
  }
}

function OrderTableRow({ order }: { order: OrderRow }) {
  return (
    <tr>
      <td className="orders__id">{order.order_id}</td>
      <td className="orders__date">
        <time dateTime={order.order_date}>{order.order_date}</time>
      </td>
      <td>
        <span className="orders__customer">{order.customer_name}</span>
        {order.customer_city ? (
          <span className="orders__sub">{order.customer_city}</span>
        ) : null}
      </td>
      <td>
        <span className={statusClass(order.status)}>{order.status}</span>
      </td>
      <td className="orders__num">{order.item_count}</td>
      <td className="orders__num">{formatTotalCents(order.total_cents)}</td>
    </tr>
  );
}

function OrdersTableView({ state }: { state: WidgetState }) {
  if (state.kind === "loading") {
    return (
      <section className="orders" aria-busy="true">
        <p className="orders__state" role="status">
          Loading orders…
        </p>
      </section>
    );
  }

  if (state.kind === "error") {
    return (
      <section className="orders">
        <p className="orders__state orders__state--error" role="alert">
          {state.message}
        </p>
      </section>
    );
  }

  const { orders, count, nextCursor, truncated } = state.data;

  return (
    <section className="orders" aria-labelledby="orders-title">
      <header className="orders__header">
        <h2 id="orders-title" className="orders__title">
          Orders
        </h2>
        <p className="orders__count">
          {count === 0
            ? "No matching orders"
            : `${count} ${count === 1 ? "order" : "orders"}`}
        </p>
      </header>

      {orders.length === 0 ? (
        <p className="orders__state" role="status">
          No orders matched those filters.
        </p>
      ) : (
        <div
          className="orders__scroll"
          role="region"
          aria-label="Orders table"
          tabIndex={0}
        >
          <table className="orders__table">
            <caption className="sr-only">
              Orders for your company, newest first
            </caption>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col">Status</th>
                <th scope="col" className="orders__num">
                  Items
                </th>
                <th scope="col" className="orders__num">
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {orders.map((order) => (
                <OrderTableRow key={order.order_id} order={order} />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {truncated !== undefined && truncated > 0 ? (
        <p className="orders__note" role="status">
          {truncated} more {truncated === 1 ? "row was" : "rows were"} left out
          to keep the response small. Narrow the filters or ask for the next
          page.
        </p>
      ) : null}

      {nextCursor ? (
        <p className="orders__note">
          More orders are available. Ask for the next page to see them.
        </p>
      ) : null}
    </section>
  );
}

function OrdersTableApp() {
  const [state, setState] = useState<WidgetState>({ kind: "loading" });

  useEffect(() => {
    let active = true;
    const app = new App(
      { name: "OrdersTable", version: "0.1.0" },
      {},
      { autoResize: true }
    );

    // Set handlers before connect() so the tool result and host context are
    // not missed during the handshake.
    app.ontoolresult = (params) => {
      if (active) setState(parseOrdersResult(params));
    };
    app.onhostcontextchanged = (context) => {
      if (active) applyHostContext(context);
    };

    void app
      .connect()
      .then(() => {
        if (active) applyHostContext(app.getHostContext());
      })
      .catch(() => {
        if (active) {
          setState({
            kind: "error",
            message:
              "Could not connect to the chat host. Reload the chat and try again.",
          });
        }
      });

    return () => {
      active = false;
    };
  }, []);

  return <OrdersTableView state={state} />;
}

const rootElement = document.getElementById("root");
if (rootElement) {
  createRoot(rootElement).render(<OrdersTableApp />);
}

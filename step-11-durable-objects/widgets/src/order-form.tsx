import * as React from "react";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@modelcontextprotocol/ext-apps/app-with-deps";
import {
  parseCreateOrderResponse,
  parseOrderFormResult,
  validateOrderForm,
  type CreateOrderOutcome,
  type OrderFormPrefill,
} from "./order-form-data";
import { formatCents } from "./format";
import { applyHostContext } from "./host";
import "./base.css";
import "./order-form.css";

type SetupState =
  | { kind: "loading" }
  | { kind: "ready"; prefill: OrderFormPrefill }
  | { kind: "error"; message: string };

interface FormLine {
  id: number;
  productId: string;
  quantity: string;
}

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

function CreatedOrderView({
  outcome,
  onReset,
}: {
  outcome: Extract<CreateOrderOutcome, { kind: "created" }>;
  onReset: () => void;
}) {
  const order = outcome.order;
  return (
    <section className="order-form" aria-labelledby="order-created-title">
      <header className="order-form__header">
        <h2 id="order-created-title" className="order-form__title">
          Order created
        </h2>
      </header>
      <p className="order-form__success" role="status">
        Order {order.order_id} for {order.customer_name} was saved.
      </p>

      <dl className="order-form__summary">
        <div>
          <dt>Order</dt>
          <dd className="mono">{order.order_id}</dd>
        </div>
        <div>
          <dt>Status</dt>
          <dd>
            <span className={statusClass(order.status)}>{order.status}</span>
          </dd>
        </div>
        <div>
          <dt>Customer</dt>
          <dd>
            {order.customer_name}{" "}
            <span className="order-lines__id">{order.customer_id}</span>
          </dd>
        </div>
        <div>
          <dt>Date</dt>
          <dd>
            <time dateTime={order.order_date}>{order.order_date}</time>
          </dd>
        </div>
      </dl>

      <table className="order-lines">
        <caption>Order lines</caption>
        <thead>
          <tr>
            <th scope="col">Product</th>
            <th scope="col" className="num">
              Qty
            </th>
            <th scope="col" className="num">
              Unit price
            </th>
            <th scope="col" className="num">
              Line total
            </th>
          </tr>
        </thead>
        <tbody>
          {order.items.map((item) => (
            <tr key={item.product_id}>
              <td>
                <span className="order-lines__name">{item.product_name}</span>
                <span className="order-lines__id">{item.product_id}</span>
              </td>
              <td className="num">{item.quantity}</td>
              <td className="num">{formatCents(item.unit_price_cents)}</td>
              <td className="num">{formatCents(item.line_total_cents)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={3}>Total</td>
            <td className="num">{formatCents(order.total_cents)}</td>
          </tr>
        </tfoot>
      </table>

      <div className="order-form__actions">
        <button type="button" className="btn" onClick={onReset}>
          Create another order
        </button>
      </div>
    </section>
  );
}

function OrderFormApp() {
  const [setup, setSetup] = useState<SetupState>({ kind: "loading" });
  const [customerId, setCustomerId] = useState("");
  const [lines, setLines] = useState<FormLine[]>([]);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<CreateOrderOutcome | null>(null);
  const appRef = useRef<App | null>(null);
  const nextLineId = useRef(1);

  function newLine(productId = "", quantity = "1"): FormLine {
    const id = nextLineId.current;
    nextLineId.current += 1;
    return { id, productId, quantity };
  }

  useEffect(() => {
    let active = true;
    const app = new App(
      { name: "OrderForm", version: "0.1.0" },
      {},
      { autoResize: true }
    );
    appRef.current = app;

    // Set handlers before connect() so the tool result and host context are
    // not missed during the handshake.
    app.ontoolresult = (params) => {
      if (!active) return;
      const parsed = parseOrderFormResult(params);
      if (parsed.kind === "error") {
        setSetup({ kind: "error", message: parsed.message });
        return;
      }
      setSetup({ kind: "ready", prefill: parsed.prefill });
      setCustomerId(parsed.prefill.customer_id ?? "");
      setLines([newLine(parsed.prefill.product_id ?? "")]);
      setOutcome(null);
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
          setSetup({
            kind: "error",
            message:
              "Could not connect to the chat host. Reload the chat and try again.",
          });
        }
      });

    return () => {
      active = false;
      appRef.current = null;
    };
  }, []);

  function addLine() {
    setLines((current) =>
      current.length >= 50 ? current : [...current, newLine()]
    );
  }

  function updateLine(
    id: number,
    field: "productId" | "quantity",
    value: string
  ) {
    setLines((current) =>
      current.map((line) =>
        line.id === id ? { ...line, [field]: value } : line
      )
    );
  }

  function removeLine(id: number) {
    setLines((current) =>
      current.length <= 1 ? current : current.filter((line) => line.id !== id)
    );
  }

  function resetForAnotherOrder() {
    setCustomerId("");
    setLines([newLine()]);
    setOutcome(null);
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;

    const validation = validateOrderForm(customerId, lines);
    if (!validation.ok) {
      setOutcome({ kind: "error", message: validation.message });
      return;
    }

    const app = appRef.current;
    if (!app) {
      setOutcome({
        kind: "error",
        message:
          "The form is not connected to the server yet. Try again in a moment.",
      });
      return;
    }

    setBusy(true);
    setOutcome(null);
    try {
      // The widget holds no token and makes no HTTP request of its own.
      // callServerTool asks the host to forward this tools/call to the MCP
      // server over the user's signed-in connection. The server resolves the
      // company from the verified token, re-checks membership and role, and
      // validates the order inside the tenant transaction.
      const response = await app.callServerTool({
        name: "create_order",
        arguments: {
          customer_id: validation.payload.customer_id,
          items: validation.payload.items.map((item) => ({
            product_id: item.product_id,
            quantity: item.quantity,
          })),
        },
      });
      setOutcome(parseCreateOrderResponse(response));
    } catch {
      setOutcome({
        kind: "error",
        message:
          "Could not reach the server from this chat. Check your connection and try again.",
      });
    } finally {
      setBusy(false);
    }
  }

  if (setup.kind === "loading") {
    return (
      <section className="order-form" aria-busy="true">
        <p className="state" role="status">
          Loading order form…
        </p>
      </section>
    );
  }

  if (setup.kind === "error") {
    return (
      <section className="order-form">
        <p className="state state--error" role="alert">
          {setup.message}
        </p>
      </section>
    );
  }

  if (outcome?.kind === "created") {
    return (
      <CreatedOrderView outcome={outcome} onReset={resetForAnotherOrder} />
    );
  }

  if (outcome?.kind === "message") {
    return (
      <section className="order-form" aria-labelledby="order-submitted-title">
        <header className="order-form__header">
          <h2 id="order-submitted-title" className="order-form__title">
            Order submitted
          </h2>
        </header>
        <p className="order-form__success" role="status">
          {outcome.message}
        </p>
        <div className="order-form__actions">
          <button type="button" className="btn" onClick={resetForAnotherOrder}>
            Create another order
          </button>
        </div>
      </section>
    );
  }

  const multipleLines = lines.length > 1;
  return (
    <section className="order-form" aria-labelledby="order-form-title">
      <header className="order-form__header">
        <h2 id="order-form-title" className="order-form__title">
          New order
        </h2>
        <p className="order-form__subtitle">
          Review the details, then submit. Nothing is saved until you press
          Create order.
        </p>
      </header>

      <form className="order-form__form" onSubmit={handleSubmit} noValidate>
        <div className="field">
          <label htmlFor="order-customer-id">Customer ID</label>
          <input
            id="order-customer-id"
            className="input"
            name="customer_id"
            value={customerId}
            onChange={(event) => setCustomerId(event.target.value)}
            maxLength={200}
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
          />
          <p className="order-form__subtitle">
            Use the customer_id from your company's catalog.
          </p>
        </div>

        <fieldset className="order-form__lines" disabled={busy}>
          <legend>Products</legend>
          {lines.map((line, index) => {
            const labelSuffix = multipleLines ? ` (line ${index + 1})` : "";
            const productInputId = `order-product-${line.id}`;
            const quantityInputId = `order-quantity-${line.id}`;
            return (
              <div className="order-form__line" key={line.id}>
                <div className="field field--grow">
                  <label htmlFor={productInputId}>
                    Product ID{labelSuffix}
                  </label>
                  <input
                    id={productInputId}
                    className="input"
                    name={`items[${index}].product_id`}
                    value={line.productId}
                    onChange={(event) =>
                      updateLine(line.id, "productId", event.target.value)
                    }
                    maxLength={200}
                    autoComplete="off"
                    spellCheck={false}
                  />
                </div>
                <div className="field field--qty">
                  <label htmlFor={quantityInputId}>
                    Quantity{labelSuffix}
                  </label>
                  <input
                    id={quantityInputId}
                    className="input"
                    name={`items[${index}].quantity`}
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={1000}
                    step={1}
                    value={line.quantity}
                    onChange={(event) =>
                      updateLine(line.id, "quantity", event.target.value)
                    }
                  />
                </div>
                {multipleLines ? (
                  <button
                    type="button"
                    className="btn btn--ghost"
                    onClick={() => removeLine(line.id)}
                    aria-label={`Remove product line ${index + 1}`}
                  >
                    Remove
                  </button>
                ) : null}
              </div>
            );
          })}
          {lines.length < 50 ? (
            <button
              type="button"
              className="btn btn--ghost order-form__add"
              onClick={addLine}
            >
              Add product
            </button>
          ) : null}
        </fieldset>

        {outcome?.kind === "error" ? (
          <p className="order-form__error" role="alert">
            {outcome.message}
          </p>
        ) : null}

        <div className="order-form__actions">
          <button
            type="submit"
            className="btn btn--primary"
            disabled={busy}
            aria-busy={busy}
          >
            {busy ? "Creating order…" : "Create order"}
          </button>
        </div>
      </form>
    </section>
  );
}

const rootElement = document.getElementById("root");
if (rootElement) {
  createRoot(rootElement).render(<OrderFormApp />);
}

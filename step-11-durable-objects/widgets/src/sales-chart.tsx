import * as React from "react";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@modelcontextprotocol/ext-apps/app-with-deps";
import {
  formatRowValue,
  GROUP_BY_LABELS,
  parseSalesResult,
  type ChartRow,
  type SalesResult,
  type SalesSummaryData,
} from "./sales-data";
import { pluralize } from "./format";
import { applyHostContext } from "./host";
import "./base.css";
import "./sales-chart.css";

type WidgetState =
  | { kind: "loading" }
  | { kind: "ready"; data: SalesSummaryData }
  | { kind: "error"; message: string };

function toWidgetState(result: SalesResult): WidgetState {
  return result.kind === "ready"
    ? { kind: "ready", data: result.data }
    : { kind: "error", message: result.message };
}

function barWidth(valueCents: number, maxValueCents: number): string {
  if (maxValueCents <= 0) return "0%";
  const positive = Math.max(0, valueCents);
  const percent = (positive / maxValueCents) * 100;
  // Keep tiny non-zero bars visible; the exact number is in the text label.
  const rounded = valueCents > 0 ? Math.max(2, Math.round(percent)) : 0;
  return `${Math.min(100, rounded)}%`;
}

function ChartBars({ row, maxValueCents }: { row: ChartRow; maxValueCents: number }) {
  const detail = [row.detail, row.meta].filter(Boolean).join(" · ");
  return (
    <li className="chart__row">
      <div className="chart__head">
        <span className="chart__label">{row.label}</span>
        <span className="chart__value">{formatRowValue(row)}</span>
      </div>
      {detail ? <p className="chart__meta">{detail}</p> : null}
      {/* The bar is decorative: the label and value above carry the data. */}
      <div className="chart__track" aria-hidden="true">
        <div
          className="chart__bar"
          style={{ width: barWidth(row.valueCents, maxValueCents) }}
        />
      </div>
    </li>
  );
}

function SalesChartView({ state }: { state: WidgetState }) {
  if (state.kind === "loading") {
    return (
      <section className="chart" aria-busy="true">
        <p className="state" role="status">
          Loading sales summary…
        </p>
      </section>
    );
  }

  if (state.kind === "error") {
    return (
      <section className="chart">
        <p className="state state--error" role="alert">
          {state.message}
        </p>
      </section>
    );
  }

  const { groupBy, rows, count, truncated } = state.data;
  const maxValueCents = rows.reduce(
    (max, row) => Math.max(max, row.valueCents),
    0
  );

  return (
    <section className="chart" aria-labelledby="sales-chart-title">
      <header className="chart__header">
        <h2 id="sales-chart-title" className="chart__title">
          Sales {GROUP_BY_LABELS[groupBy]}
        </h2>
        <p className="chart__count">
          {count === 0 ? "No groups" : pluralize(count, "group")}
        </p>
      </header>

      {rows.length === 0 ? (
        <p className="state" role="status">
          No sales data to chart yet.
        </p>
      ) : (
        <figure className="chart__figure" aria-label="Sales totals by group">
          <ol className="chart__rows">
            {rows.map((row) => (
              <ChartBars
                key={row.key}
                row={row}
                maxValueCents={maxValueCents}
              />
            ))}
          </ol>
        </figure>
      )}

      {truncated !== undefined && truncated > 0 ? (
        <p className="note" role="status">
          {truncated} more {truncated === 1 ? "group was" : "groups were"} left
          out to keep the response small. Lower the limit or ask for a narrower
          summary.
        </p>
      ) : null}

      <p className="chart__footnote">
        Bar lengths compare totals. Amounts are shown in USD.
      </p>
    </section>
  );
}

function SalesChartApp() {
  const [state, setState] = useState<WidgetState>({ kind: "loading" });

  useEffect(() => {
    let active = true;
    const app = new App(
      { name: "SalesChart", version: "0.1.0" },
      {},
      { autoResize: true }
    );

    // Set handlers before connect() so the tool result and host context are
    // not missed during the handshake.
    app.ontoolresult = (params) => {
      if (active) setState(toWidgetState(parseSalesResult(params)));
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

  return <SalesChartView state={state} />;
}

const rootElement = document.getElementById("root");
if (rootElement) {
  createRoot(rootElement).render(<SalesChartApp />);
}

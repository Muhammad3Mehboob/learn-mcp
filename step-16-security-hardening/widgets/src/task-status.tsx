import * as React from "react";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "@modelcontextprotocol/ext-apps/app-with-deps";
import {
  parseReportStatusFromResult,
  parseTaskResult,
  taskInputRequestMessage,
  type ReportStatusData,
  type TaskView,
} from "./task-status-data";
import { applyHostContext } from "./host";
import "./base.css";
import "./task-status.css";

// How often the widget asks get_report_status for the task's run_id while
// the task is not finished. The taskId is the run_id.
const POLL_INTERVAL_MS = 5000;

type WidgetState =
  | { kind: "loading" }
  | {
      kind: "running";
      task: TaskView;
      report: ReportStatusData | null;
      note: string | null;
    }
  | { kind: "report"; report: ReportStatusData }
  | { kind: "error"; message: string };

function formatUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function progressLine(report: ReportStatusData): string | null {
  if (report.pages_total !== null && report.pages_total > 0) {
    const done = report.pages_done ?? 0;
    return `${done}/${report.pages_total} pages`;
  }
  return null;
}

function statusLabel(status: string): string {
  switch (status) {
    case "published":
      return "Finished";
    case "refused":
      return "Refused";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
    case "awaiting_confirmation":
      return "Waiting for confirmation";
    case "awaiting_approval":
      return "Waiting for approval";
    case "running":
      return "Running";
    case "queued":
      return "Queued";
    default:
      return status;
  }
}

function ProgressView({
  task,
  report,
  note,
}: {
  task: TaskView;
  report: ReportStatusData | null;
  note: string | null;
}) {
  const status = report?.status ?? task.status;
  const step = report?.current_step ?? task.statusMessage ?? "Working";
  const pages = report ? progressLine(report) : null;
  const range =
    report?.from && report?.to ? `${report.from} to ${report.to}` : null;

  return (
    <section className="task-status" aria-labelledby="task-status-title">
      <header className="task-status__header">
        <h2 id="task-status-title" className="task-status__title">
          Sales report
        </h2>
        <p className="task-status__meta">{statusLabel(status)}</p>
      </header>
      <dl className="task-status__rows">
        <div className="task-status__row">
          <dt>Task</dt>
          <dd className="task-status__mono">{task.taskId}</dd>
        </div>
        <div className="task-status__row">
          <dt>Current step</dt>
          <dd>{step}</dd>
        </div>
        {pages ? (
          <div className="task-status__row">
            <dt>Progress</dt>
            <dd>{pages}</dd>
          </div>
        ) : null}
        {range ? (
          <div className="task-status__row">
            <dt>Range</dt>
            <dd>{range}</dd>
          </div>
        ) : null}
      </dl>
      {note ? (
        <p className="task-status__note" role="status">
          {note}
        </p>
      ) : null}
      {status === "awaiting_confirmation" ? (
        <p className="task-status__note">
          The client will show a form to confirm this range. The task continues
          after the answer is sent.
        </p>
      ) : null}
    </section>
  );
}

function ReportView({ report }: { report: ReportStatusData }) {
  const range =
    report.from && report.to ? `${report.from} to ${report.to}` : null;
  const isPublished = report.status === "published";
  const summary = report.summary;

  return (
    <section className="task-status" aria-labelledby="task-status-report-title">
      <header className="task-status__header">
        <h2 id="task-status-report-title" className="task-status__title">
          Sales report
        </h2>
        <p className="task-status__meta">{statusLabel(report.status)}</p>
      </header>

      <dl className="task-status__rows">
        {range ? (
          <div className="task-status__row">
            <dt>Range</dt>
            <dd>{range}</dd>
          </div>
        ) : null}
        {summary ? (
          <>
            <div className="task-status__row">
              <dt>Orders</dt>
              <dd>{summary.order_count}</dd>
            </div>
            <div className="task-status__row">
              <dt>Total</dt>
              <dd>{formatUsd(summary.total_cents)}</dd>
            </div>
          </>
        ) : report.order_count !== null ? (
          <div className="task-status__row">
            <dt>Orders</dt>
            <dd>{report.order_count}</dd>
          </div>
        ) : null}
      </dl>

      {report.reason ? (
        <p
          className={isPublished ? "task-status__note" : "task-status__error"}
          role={isPublished ? "status" : "alert"}
        >
          {report.reason}
        </p>
      ) : null}

      {summary && summary.monthly.length > 0 ? (
        <div className="task-status__block">
          <h3 className="task-status__subtitle">Monthly totals</h3>
          <ul className="task-status__list">
            {summary.monthly.map((m) => (
              <li key={m.month}>
                <span className="task-status__mono">{m.month}</span>:{" "}
                {formatUsd(m.total_cents)} ({m.order_count} orders)
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {summary && summary.top_products.length > 0 ? (
        <div className="task-status__block">
          <h3 className="task-status__subtitle">Top products</h3>
          <ul className="task-status__list">
            {summary.top_products.map((p) => (
              <li key={p.name}>
                {p.name}: {formatUsd(p.total_cents)}
                {typeof p.units === "number" ? ` (${p.units} units)` : ""}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {summary && summary.top_customers.length > 0 ? (
        <div className="task-status__block">
          <h3 className="task-status__subtitle">Top customers</h3>
          <ul className="task-status__list">
            {summary.top_customers.map((c) => (
              <li key={c.name}>
                {c.name}: {formatUsd(c.total_cents)}
                {typeof c.order_count === "number"
                  ? ` (${c.order_count} orders)`
                  : ""}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

function TaskStatusApp() {
  const [state, setState] = useState<WidgetState>({ kind: "loading" });
  const appRef = useRef<App | null>(null);

  useEffect(() => {
    let active = true;
    const app = new App(
      { name: "TaskStatus", version: "0.1.0" },
      {},
      { autoResize: true }
    );
    appRef.current = app;

    // Set handlers before connect() so the tool result and host context
    // are not missed during the handshake.
    app.ontoolresult = (params) => {
      if (!active) return;
      const parsed = parseTaskResult(params);
      if (parsed.kind === "error") {
        setState({ kind: "error", message: parsed.message });
        return;
      }
      if (parsed.kind === "task") {
        // A finished task may carry the saved report in its result.
        const terminalTask =
          parsed.task.status === "completed" ||
          parsed.task.status === "failed" ||
          parsed.task.status === "cancelled";
        if (terminalTask) {
          const report = parseReportStatusFromResult(parsed.task.result);
          if (report) {
            setState({ kind: "report", report });
            return;
          }
          // No embedded report: show a terminal status from the task itself.
          setState({
            kind: "report",
            report: {
              status: parsed.task.status,
              current_step: parsed.task.statusMessage ?? "",
              reason: parsed.task.statusMessage ?? null,
              finished: true,
              order_count: null,
              pages_done: null,
              pages_total: null,
              summary: null,
              from: null,
              to: null,
            },
          });
          return;
        }
        setState({
          kind: "running",
          task: parsed.task,
          report: null,
          note: taskInputRequestMessage(parsed.task),
        });
        return;
      }
      if (parsed.report.finished) {
        setState({ kind: "report", report: parsed.report });
      } else {
        // A direct get_report_status result (no task wrapper): show progress.
        setState({
          kind: "running",
          task: {
            taskId: "report",
            status: parsed.report.status,
            statusMessage: parsed.report.current_step,
          },
          report: parsed.report,
          note: null,
        });
      }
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
      appRef.current = null;
    };
  }, []);

  // While the task is not finished, ask get_report_status (the taskId is
  // the run_id) so the widget can show live progress and then the report.
  useEffect(() => {
    if (state.kind !== "running") return;
    const taskId = state.task.taskId;
    if (!taskId || taskId === "report") return;

    const poll = () => {
      const app = appRef.current;
      if (!app) return;
      void app
        .callServerTool({
          name: "get_report_status",
          arguments: { run_id: taskId },
        })
        .then((response) => {
          const report = parseReportStatusFromResult(response);
          if (!report) return;
          setState((current) => {
            if (current.kind !== "running") return current;
            if (report.finished) return { kind: "report", report };
            return {
              kind: "running",
              task: current.task,
              report,
              note:
                report.status === "awaiting_confirmation"
                  ? "This report covers more than a year of orders. Confirm the range to continue."
                  : current.note,
            };
          });
        })
        .catch(() => {
          // Ignore polling failures; the current display stays.
        });
    };

    poll();
    const interval = setInterval(poll, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [state.kind, state.kind === "running" ? state.task.taskId : ""]);

  if (state.kind === "loading") {
    return (
      <section className="task-status" aria-busy="true">
        <p className="state" role="status">
          Loading sales report task...
        </p>
      </section>
    );
  }

  if (state.kind === "error") {
    return (
      <section className="task-status">
        <p className="task-status__error" role="alert">
          {state.message}
        </p>
      </section>
    );
  }

  if (state.kind === "report") {
    return <ReportView report={state.report} />;
  }

  return (
    <ProgressView task={state.task} report={state.report} note={state.note} />
  );
}

const rootElement = document.getElementById("root");
if (rootElement) {
  createRoot(rootElement).render(<TaskStatusApp />);
}

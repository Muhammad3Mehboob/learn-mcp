import { describe, expect, it } from "vitest";
import matrix from "../evals/tool-matrix.json";
import { TOOL_SCOPES } from "../src/scopes";

// Eval-eligible tools for the choice-only eval (the eval never executes tools).
// Includes read-only tools plus selected write tools the user asked to include.
const EVAL_ELIGIBLE = new Set([
  "describe_schema",
  "search_sales_policy",
  "find_products",
  "answer_business_question",
  "list_orders",
  "get_sales_summary",
  "open_order_form",
  "get_import_status",
  "get_report_status",
  "view_draft",
  "list_recent_events",
  "compare_designs",
  "list_my_companies",
  "get_company_settings",
  "get_company_playbook",
  "list_company_members",
  "add_to_draft",
  "start_sales_report",
  "generate_sales_report",
  "clear_draft",
  "update_company_settings",
]);

describe("tool matrix", () => {
  it("covers all 30 tools exactly once", () => {
    const names = matrix.tools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.sort()).toEqual(Object.keys(TOOL_SCOPES).sort());
  });

  it("records unit, integration and eval for every tool", () => {
    for (const entry of matrix.tools) {
      expect(typeof entry.name).toBe("string");
      expect(typeof entry.unit).toBe("string");
      expect(typeof entry.integration).toBe("string");
      expect(typeof entry.eval).toBe("string");
      expect(entry.unit.length).toBeGreaterThan(0);
      expect(entry.integration.length).toBeGreaterThan(0);
      expect(entry.eval.length).toBeGreaterThan(0);
    }
  });

  it("marks eval-eligible tools as yes (choice-only; never executed)", () => {
    for (const entry of matrix.tools) {
      if (EVAL_ELIGIBLE.has(entry.name)) {
        expect(entry.eval.startsWith("yes")).toBe(true);
      } else {
        expect(entry.eval).toContain("none (write/admin tool");
      }
    }
  });
});

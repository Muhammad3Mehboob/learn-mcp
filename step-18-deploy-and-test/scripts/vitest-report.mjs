// Shared Vitest JSON report checker for CI and the staging cross-tenant gate.
//
// CI must fail closed: a missing report, a failed test or suite, an empty run,
// or any skipped/pending/todo test is a failure. Raw test failure messages are
// never printed here because they can contain connection details.
import { existsSync, readFileSync } from "node:fs";

export function evaluateVitestReport(reportPath, options = {}) {
  const { expectedFiles = [] } = options;
  const failures = [];
  if (!existsSync(reportPath)) {
    throw new Error("Vitest JSON report was not written.");
  }
  let report;
  try {
    report = JSON.parse(readFileSync(reportPath, "utf8"));
  } catch {
    throw new Error("Vitest JSON report is not valid JSON.");
  }

  const total = Number(report.numTotalTests ?? 0);
  const passed = Number(report.numPassedTests ?? 0);
  const failed = Number(report.numFailedTests ?? 0);
  const pending = Number(report.numPendingTests ?? 0);
  const todo = Number(report.numTodoTests ?? 0);
  const failedSuites = Number(report.numFailedTestSuites ?? 0);
  const pendingSuites = Number(report.numPendingTestSuites ?? 0);

  if (report.success !== true) failures.push("run did not report success");
  if (failedSuites !== 0) failures.push(`${failedSuites} test suite(s) failed`);
  if (pendingSuites !== 0) failures.push(`${pendingSuites} test suite(s) skipped`);
  if (failed !== 0) failures.push(`${failed} test(s) failed`);
  if (pending !== 0) failures.push(`${pending} test(s) skipped/pending`);
  if (todo !== 0) failures.push(`${todo} test(s) marked todo`);
  if (total <= 0) failures.push("no tests ran");
  if (passed !== total) failures.push(`${passed} passed of ${total} total`);

  const suiteFiles = new Set();
  let skippedAssertions = 0;
  let nonPassedAssertions = 0;
  for (const suite of report.testResults ?? []) {
    if (suite?.name) suiteFiles.add(String(suite.name).replace(/\\/g, "/"));
    for (const assertion of suite?.assertionResults ?? []) {
      const status = assertion?.status;
      if (status === "passed") continue;
      if (status === "pending" || status === "skipped" || status === "todo") {
        skippedAssertions++;
      } else {
        nonPassedAssertions++;
      }
    }
  }
  if (skippedAssertions > 0) {
    failures.push(`${skippedAssertions} assertion(s) were skipped`);
  }
  if (nonPassedAssertions > 0) {
    failures.push(`${nonPassedAssertions} assertion(s) did not pass`);
  }

  const normalizedExpected = expectedFiles.map((file) =>
    String(file).replace(/\\/g, "/")
  );
  for (const expected of normalizedExpected) {
    const found = [...suiteFiles].some(
      (suiteFile) =>
        suiteFile === expected || suiteFile.endsWith(`/${expected}`)
    );
    if (!found) failures.push(`expected test file did not run: ${expected}`);
  }

  return {
    ok: failures.length === 0,
    total,
    passed,
    failed,
    skipped: pending + todo + skippedAssertions,
    suiteCount: suiteFiles.size,
    failures,
  };
}

// CLI wrapper around vitest-report.mjs.
//
//   node scripts/check-vitest-report.mjs <report.json> [expected-test-file ...]
//
// Exits non-zero on any failed suite, failed test, skipped/pending/todo test,
// empty run, missing report or missing expected test file.
import { evaluateVitestReport } from "./vitest-report.mjs";

const [reportPath, ...expectedFiles] = process.argv.slice(2);
if (!reportPath) {
  console.error(
    "Usage: node scripts/check-vitest-report.mjs <report.json> [expected-test-file ...]"
  );
  process.exit(1);
}

try {
  const result = evaluateVitestReport(reportPath, { expectedFiles });
  if (!result.ok) {
    console.error("FAIL: Vitest report did not meet the CI requirements:");
    for (const failure of result.failures) console.error(`- ${failure}`);
    process.exit(1);
  }
  console.log(
    `OK: ${result.passed}/${result.total} tests passed in ${result.suiteCount} suite(s); 0 failed, 0 skipped.`
  );
} catch (err) {
  console.error(
    `FAIL: ${err instanceof Error ? err.message : "could not read Vitest report"}`
  );
  process.exit(1);
}

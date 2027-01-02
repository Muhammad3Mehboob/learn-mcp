// Eval regression gate for the staging sales eval run.
//
// The gate reads the automated pass line from evals/results.md:
//
//   Passed N/M.
//
// and compares it with the committed baseline in evals/baseline.json. The
// baseline is deliberately fail-closed: until a real staging run has been
// recorded and reviewed, no production release is allowed. A pass-rate drop,
// missing result, or smaller eval set blocks the release.
//
//   npm run evals:gate -- --env staging
//   npm run evals:baseline -- --env staging --commit <full-sha>
//
// Recording a baseline is an owner/reviewer action after a real staging eval
// run; it is never performed automatically by CI.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const STEP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_RESULTS = resolve(STEP_DIR, "evals", "results.md");
const DEFAULT_BASELINE = resolve(STEP_DIR, "evals", "baseline.json");

function fail(message) {
  const err = new Error(message);
  err.safe = true;
  return err;
}

function parseArgs(argv) {
  let mode = "check";
  const options = {
    results: DEFAULT_RESULTS,
    baseline: DEFAULT_BASELINE,
    env: "staging",
    commit: process.env.GITHUB_SHA ?? "",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") {
      mode = "check";
    } else if (arg === "--record") {
      mode = "record";
    } else if (arg === "--results") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) throw fail("Missing value for --results.");
      options.results = resolve(next);
    } else if (arg === "--baseline") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) throw fail("Missing value for --baseline.");
      options.baseline = resolve(next);
    } else if (arg === "--env") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) throw fail("Missing value for --env.");
      options.env = next;
    } else if (arg === "--commit") {
      const next = argv[++i];
      if (!next || next.startsWith("--")) throw fail("Missing value for --commit.");
      options.commit = next;
    } else {
      throw fail(`Unexpected argument: ${arg}`);
    }
  }
  return { mode, ...options };
}

export function parseEvalResults(text) {
  const envMatch = text.match(/^Environment:\s*(\S+)\s*$/m);
  const passMatch = text.match(/^Passed\s+(\d+)\/(\d+)\.\s*$/m);
  if (!passMatch) {
    throw fail("evals/results.md has no automated `Passed N/M.` result.");
  }
  const passed = Number(passMatch[1]);
  const total = Number(passMatch[2]);
  if (!Number.isInteger(passed) || !Number.isInteger(total) || total <= 0) {
    throw fail("evals/results.md has an invalid Passed N/M result.");
  }
  if (passed < 0 || passed > total) {
    throw fail("evals/results.md has a pass count larger than the total.");
  }
  return { environment: envMatch?.[1] ?? null, passed, total };
}

function readBaseline(path) {
  if (!existsSync(path)) {
    throw fail("evals/baseline.json is missing. Production is blocked until a baseline is recorded.");
  }
  let baseline;
  try {
    baseline = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw fail("evals/baseline.json is not valid JSON.");
  }
  return baseline;
}

function check(options) {
  if (!existsSync(options.results)) {
    throw fail("evals/results.md is missing; run the staging eval first.");
  }
  const text = readFileSync(options.results, "utf8");
  const current = parseEvalResults(text);
  if (current.environment !== options.env) {
    throw fail(
      `evals/results.md is for environment "${current.environment ?? "unknown"}", expected "${options.env}".`
    );
  }
  const baseline = readBaseline(options.baseline);
  if (
    baseline.established !== true ||
    !Number.isInteger(baseline.passed) ||
    !Number.isInteger(baseline.total) ||
    baseline.total <= 0
  ) {
    throw fail(
      "No eval baseline is established yet. Fail-closed: after a real staging eval pass, record evals/baseline.json with `npm run evals:baseline -- --env staging --commit <sha>` and get it reviewed before production."
    );
  }
  if (current.total < baseline.total) {
    throw fail(
      `Eval case count dropped from ${baseline.total} to ${current.total}; production is blocked.`
    );
  }
  // Compare pass rates without floating point rounding.
  const regressed =
    current.passed * baseline.total < baseline.passed * current.total;
  if (regressed) {
    throw fail(
      `Eval pass rate dropped from ${baseline.passed}/${baseline.total} to ${current.passed}/${current.total}; production is blocked.`
    );
  }
  console.log(
    `OK: staging eval pass rate ${current.passed}/${current.total} meets baseline ${baseline.passed}/${baseline.total}.`
  );
}

function record(options) {
  if (options.env !== "staging") {
    throw fail("Only the staging eval run can establish the release baseline.");
  }
  if (!/^[0-9a-f]{40}$/i.test(options.commit)) {
    throw fail("Recording a baseline requires --commit <full 40-character git SHA>.");
  }
  if (!existsSync(options.results)) {
    throw fail("evals/results.md is missing; run the staging eval first.");
  }
  const text = readFileSync(options.results, "utf8");
  const current = parseEvalResults(text);
  if (current.environment !== "staging") {
    throw fail(
      `evals/results.md is for environment "${current.environment ?? "unknown"}", expected "staging".`
    );
  }
  const baseline = {
    schema: 1,
    environment: "staging",
    established: true,
    passed: current.passed,
    total: current.total,
    passRate: current.passed / current.total,
    commit: options.commit.toLowerCase(),
    recordedAt: new Date().toISOString(),
  };
  writeFileSync(options.baseline, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
  console.log(
    `Recorded staging eval baseline ${current.passed}/${current.total} at ${baseline.commit}. Review and commit evals/baseline.json.`
  );
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.mode === "record") {
    record(options);
  } else {
    check(options);
  }
}

main();

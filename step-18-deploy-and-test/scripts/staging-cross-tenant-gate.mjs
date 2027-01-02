// Staging cross-tenant release gate.
//
// Creates a disposable Neon branch from the non-production project's staging
// branch (init_source: parent-data), resets the branch-scoped role passwords
// (neondb_owner and learn_mcp_connector), runs the DB-backed cross-tenant
// suites against the disposable branch URLs only, checks the Vitest JSON
// report (zero failed/skipped, expected test files present), and deletes the
// disposable branch in a finally block.
//
// Required environment (CI secrets or the owner's shell):
//   NEON_API_KEY        Neon API key (personal access token)
//   NEON_PROJECT_ID     the non-production Neon project id
//   NEON_STAGING_BRANCH_ID   optional; the staging branch id. When omitted,
//                      the script lists the project branches and uses the one
//                      named "staging".
//
// The gate never runs against the live staging database or production; it
// only uses connection URIs returned for the disposable branch.
//
// Usage: node scripts/staging-cross-tenant-gate.mjs
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const NEON_API_BASE = "https://console.neon.tech/api/v2";
const STEP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const CROSS_TENANT_TEST_FILES = [
  "tests/tenancy/cross-tenant-data.test.ts",
  "tests/isolation-guards.test.ts",
  "tests/data-matrix.test.ts",
];

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) fail(`${name} is required (set it in the shell or CI secrets).`);
  return value;
}

async function neonRequest(path, options = {}) {
  const { method = "GET", body } = options;
  const res = await fetch(`${NEON_API_BASE}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${requireEnv("NEON_API_KEY")}`,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Neon API ${method} ${path} failed: ${res.status} ${text}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

async function listBranches(projectId) {
  const data = await neonRequest(`/projects/${projectId}/branches`);
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.branches)) return data.branches;
  if (Array.isArray(data?.items)) return data.items;
  throw new Error("Neon API branch list response has no array.");
}

async function getBranch(projectId, branchId) {
  return neonRequest(`/projects/${projectId}/branches/${encodeURIComponent(branchId)}`);
}

async function waitForBranchReady(projectId, branchId, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let state = null;
    try {
      const branch = await getBranch(projectId, branchId);
      // The API may wrap the branch in an object or return it directly.
      state = branch?.branch?.current_state ?? branch?.current_state ?? null;
    } catch {
      state = null;
    }
    if (state === "ready") return;
    if (state === "failed") throw new Error(`Disposable branch ${branchId} failed.`);
    if (Date.now() > deadline) throw new Error(`Timed out waiting for disposable branch ${branchId} to become ready.`);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 2000));
  }
}

async function createDisposableBranch(projectId, parentBranchId, name) {
  const body = {
    endpoints: [{ type: "read_write" }],
    branch: { parent_id: parentBranchId, name, init_source: "parent-data" },
  };
  const data = await neonRequest(`/projects/${projectId}/branches`, { method: "POST", body });
  const branch = data?.branch;
  if (!branch?.id) throw new Error("Neon API did not return a branch id.");
  return branch;
}

async function resetRolePassword(projectId, branchId, roleName) {
  await neonRequest(
    `/projects/${projectId}/branches/${encodeURIComponent(branchId)}/roles/${encodeURIComponent(roleName)}/reset_password`,
    { method: "POST" }
  );
}

async function getConnectionUri(projectId, branchId, databaseName, roleName) {
  const data = await neonRequest(
    `/projects/${projectId}/connection_uri?database_name=${encodeURIComponent(databaseName)}` +
      `&role_name=${encodeURIComponent(roleName)}&branch_id=${encodeURIComponent(branchId)}&pooled=false`
  );
  if (!data?.uri) throw new Error(`Neon API returned no uri for database ${databaseName} role ${roleName}.`);
  return data.uri;
}

async function deleteBranch(projectId, branchId) {
  await neonRequest(`/projects/${projectId}/branches/${encodeURIComponent(branchId)}`, { method: "DELETE" });
}

async function runCrossTenantSuites(testDatabaseUrl, testConnectorDatabaseUrl) {
  // The tests read TEST_DATABASE_URL / TEST_CONNECTOR_DATABASE_URL from the
  // process environment; the Vitest globalSetup applies the migrations to
  // the disposable branch using TEST_DATABASE_URL.
  process.env.TEST_DATABASE_URL = testDatabaseUrl;
  process.env.TEST_CONNECTOR_DATABASE_URL = testConnectorDatabaseUrl;

  const reportPath = resolve(STEP_DIR, ".tmp-cross-tenant-vitest-report.json");
  const args = [
    "vitest", "run",
    ...CROSS_TENANT_TEST_FILES,
    "--reporter=json",
    `--outputFile=${reportPath}`,
  ];
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  // Quote the output path for Windows shell:true because the workspace path can contain spaces.
  const shellArgs =
    process.platform === "win32"
      ? ["vitest", "run", ...CROSS_TENANT_TEST_FILES, "--reporter=json", `--outputFile=\"${reportPath}\"`]
      : args;
  const spawnResult = spawnSync(npx, shellArgs, {
    cwd: STEP_DIR,
    env: process.env,
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  if (spawnResult.error) {
    throw new Error(`Could not run vitest: ${spawnResult.error.message}`);
  }
  if (spawnResult.status !== 0) {
    throw new Error(
      `Cross-tenant vitest run failed (status ${spawnResult.status}).\n${spawnResult.stdout}\n${spawnResult.stderr}`
    );
  }
  // Fail-closed report check: zero failed/skip/pending/todo, expected files run.
  const checkResult = spawnSync(
    process.execPath,
    [
      resolve(STEP_DIR, "scripts/check-vitest-report.mjs"),
      reportPath,
      ...CROSS_TENANT_TEST_FILES,
    ],
    { cwd: STEP_DIR, encoding: "utf8" }
  );
  if (checkResult.status !== 0) {
    throw new Error(
      `Cross-tenant Vitest report check failed:\n${checkResult.stdout}\n${checkResult.stderr}`
    );
  }
  console.log(checkResult.stdout.trim());
}

async function main() {
  const projectId = requireEnv("NEON_PROJECT_ID");
  let parentBranchId = process.env.NEON_STAGING_BRANCH_ID;
  if (!parentBranchId) {
    const branches = await listBranches(projectId);
    const staging = branches.find((b) => b?.name === "staging");
    if (!staging?.id) fail("Could not find the staging branch on the non-production Neon project.");
    parentBranchId = staging.id;
  }

  const branchName = `step-18-disposable-${Date.now()}`;
  const branch = await createDisposableBranch(projectId, parentBranchId, branchName);
  const disposableBranchId = branch.id;
  console.log(`Created disposable branch ${branchName} (${disposableBranchId}) from ${parentBranchId}.`);
  try {
    await waitForBranchReady(projectId, disposableBranchId);
    console.log(`Disposable branch ${branchName} is ready.`);

    // Reset the branch-scoped role passwords so the connector URL below
    // uses the fresh password for this disposable branch only.
    for (const role of ["neondb_owner", "learn_mcp_connector"]) {
      await resetRolePassword(projectId, disposableBranchId, role);
    }
    console.log("Reset neondb_owner and learn_mcp_connector passwords on the disposable branch.");

    const ownerUrl = await getConnectionUri(projectId, disposableBranchId, "neondb", "neondb_owner");
    const connectorUrl = await getConnectionUri(projectId, disposableBranchId, "neondb", "learn_mcp_connector");
    console.log("Got disposable connection URIs (never printed).");

    await runCrossTenantSuites(ownerUrl, connectorUrl);
  } finally {
    // The branch is deleted even if the tests fail, so no disposable branch
    // is left behind.
    try {
      await deleteBranch(projectId, disposableBranchId);
      console.log(`Deleted disposable branch ${disposableBranchId}.`);
    } catch (err) {
      console.error(`Warning: could not delete disposable branch ${disposableBranchId}: ${err.message}`);
    }
  }
}

main().catch((err) => {
  console.error(`Cross-tenant gate failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { AtlasDatabase } from "../src/core/database.js";
import { type Handoff, selectHandoffPaths } from "../src/core/handoff.js";
import { ledgerPath, stageLedgerEntry } from "../src/core/ledger.js";
import { approveProposal, createProposal, listProposals } from "../src/core/proposals.js";
import type { HealthReport } from "../src/core/types.js";
import { commitFile, createFixtureRepository, initializeFixture, removeFixture } from "./helpers.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const fixtures: string[] = [];
afterEach(() => {
  while (fixtures.length) removeFixture(fixtures.pop() as string);
});

function fixture() {
  const root = createFixtureRepository();
  fixtures.push(root);
  return root;
}

function run(root: string, args: string[], status = 0): string {
  const result = spawnSync(process.execPath, [cli, ...args, "--repo", root], { encoding: "utf8", windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr || result.stdout.slice(0, 300));
  if (status === 1) {
    assert.equal(result.stdout, "");
    return result.stderr;
  }
  return result.stdout;
}

function report(root: string, args: string[], status = 0) {
  const { generatedAt, ...rest } = JSON.parse(run(root, args, status)) as HealthReport;
  assert.ok(Number.isFinite(Date.parse(generatedAt)));
  return rest;
}

test("handoff ranking distinguishes task verbs, fixture files and test conventions", () => {
  const paths = [".github/dependency-review.yml", "src/mcp/server.ts", "tests/mcp.test.ts", "tests/fixtures/mcp.json"];
  const mcp = selectHandoffPaths("Review MCP", paths);
  assert.deepEqual(mcp.files, ["src/mcp/server.ts", "tests/fixtures/mcp.json"]);
  assert.deepEqual(mcp.tests, ["tests/mcp.test.ts"]);
  assert.deepEqual(selectHandoffPaths("review", paths).files, [".github/dependency-review.yml"]);
  const names = ["RetryTest.java", "retry_spec.rb", "test_retry.py", "retry_test.go", "retry.spec.ts"];
  const retries = selectHandoffPaths("Check retries", ["src/retry.ts", ...names, "src/retry.ts"]);
  assert.deepEqual(retries.files, ["src/retry.ts"]);
  assert.equal(retries.tests.length, 4);
  assert.equal(retries.omittedMatches, 1);
});

test("invalid health and handoff arguments fail before repository lookup", () => {
  const root = fixture();
  for (const flags of [
    ["--brief", "--json"],
    ["--json", "--brief"],
  ]) {
    assert.match(run(root, ["health", ...flags], 1), /cannot be combined/);
  }
  assert.match(run(root, ["health", "--brief", "false"], 1), /exactly 0 positional/);
  assert.match(run(root, ["health", "--brief", "--brief"], 1), /only once/);
  assert.match(run(root, ["validate", "--brief"], 1), /does not accept --brief/);
  assert.match(run(root, ["handoff"], 1), /requires an argument/);
  assert.match(run(root, ["handoff", "billing", "--html", "--json"], 1), /cannot be combined/);
  assert.match(run(root, ["handoff", "billing", "--html=true"], 1), /does not accept a value/);
  assert.match(run(root, ["handoff", "billing", "--override", "ignored"], 1), /does not accept --override/);
  assert.match(run(root, ["health", "--brief"], 1), /not initialized/);
  assert.equal(existsSync(path.join(root, ".context-atlas")), false);
});

test("handoff ranks bounded paths and test hints without disclosing ignored files, secrets or source", () => {
  const root = fixture();
  mkdirSync(path.join(root, "tests"));
  writeFileSync(path.join(root, ".atlasignore"), "src/payments/billing-private.ts\n");
  const secret = `sk-${"x".repeat(26)}`;
  for (const filename of [
    "retry.ts",
    "billing-private.ts",
    "billing.key",
    `billing-${secret}.ts`,
    "billing-1.ts",
    "billing-2.ts",
    "billing-3.ts",
  ]) {
    writeFileSync(path.join(root, "src/payments", filename), "// synthetic body withheld\n");
  }
  writeFileSync(path.join(root, "tests/billing.test.ts"), "// test\n");
  writeFileSync(path.join(root, "test_billing.py"), "# test\n");
  initializeFixture(root);
  const ledger = readFileSync(ledgerPath(root));
  const args = ["handoff", "Change billing retries"];
  const output = run(root, [...args, "--json"]);
  const { health, navigation, scope, schemaVersion } = JSON.parse(output) as Handoff;
  assert.equal(schemaVersion, 1);
  assert.equal(scope, "navigation-only");
  assert.equal(health.indexed, true);
  assert.equal(health.overview, "not current");
  assert.equal(navigation.available, true);
  assert.equal(navigation.files.length, 4);
  assert.equal(navigation.omittedMatches, 1);
  assert.deepEqual([...navigation.tests].sort(), ["test_billing.py", "tests/billing.test.ts"]);
  const retries = JSON.parse(run(root, ["handoff", "retries", "--json"])) as Handoff;
  assert.deepEqual(retries.navigation.files, ["src/payments/retry.ts"]);
  const text = run(root, args);
  assert.match(text, /1 more match omitted/);
  assert.match(text, /tests\/billing\.test\.ts/);
  const html = run(root, ["handoff", 'billing <img src=x onerror="bad"> & retries', "--html"]);
  assert.match(html, /&lt;img src=x onerror=&quot;bad&quot;&gt; &amp; retries/);
  assert.match(html, /default-src 'none'/);
  assert.match(html, /type="checkbox"/);
  assert.doesNotMatch(html, /<(?:script|img|iframe|link)\b/i);
  for (const body of [output, text, html]) {
    assert.doesNotMatch(body, /billing-private|billing\.key|synthetic body withheld|sk-xxxx|OPENAI_API_KEY/);
    assert.ok(!body.includes(root));
  }
  assert.match(run(root, ["handoff", "unmatchedIdentifier"]), /No matching paths/);
  assert.deepEqual(readFileSync(ledgerPath(root)), ledger);
  for (const input of [" ", "a".repeat(241), "billing\nspoof", "billing\u202eabc", secret]) {
    const error = run(root, ["handoff", input], 1);
    assert.match(error, /single-line task|sensitive data/);
    assert.ok(!error.includes(secret));
  }
});

test("a conflicting proposal blocks navigation even with a current index and a reviewed overview", () => {
  const root = fixture();
  initializeFixture(root);
  const [proposal] = listProposals(root, "pending");
  assert.ok(proposal?.targetId);
  approveProposal(root, proposal.id, "Simulated review of the synthetic fixture.", "human:handoff-test");
  const initial = report(root, ["health"]);
  assert.deepEqual(report(root, ["health", "--json"]), initial);
  assert.deepEqual(report(root, ["validate"]), initial);
  for (const limit of [2, 3]) {
    createProposal(root, {
      kind: "context_update",
      title: `Retry policy ${limit}`,
      summary: `Stop after ${limit} attempts.`,
      targetId: proposal.targetId,
      evidenceIds: proposal.evidenceIds,
    });
  }
  const blocked = report(root, ["health"]);
  assert.equal(blocked.verdict, "blocked");
  const history = JSON.parse(run(root, ["handoff", "src/payments/billing.ts", "--history", "--json"], 2));
  assert.equal(history.navigation.history, null);
  assert.equal(history.navigation.focus, null);
  assert.equal(history.navigation.available, false);
  assert.deepEqual(history.navigation.tests, []);
  assert.deepEqual(report(root, ["health", "--json"]), blocked);
  assert.deepEqual(report(root, ["validate"], 2), blocked);
  const brief = run(root, ["health", "--brief"]);
  assert.match(brief, /^BLOCKED .*pending proposals 2\nIndex current \| Reviewed overview withheld\nCRITICAL .*proposal-conflicts/);
  assert.match(brief, /CRITICAL [\s\S]*\nStop\./);
  assert.doesNotMatch(brief, /runs sync|approve an overview/);
  for (const flags of [[], ["--json"], ["--html"]]) {
    const body = run(root, ["handoff", "billing", ...flags], 2);
    assert.match(body, /proposal-conflicts/);
    assert.match(body, /Stop\./);
    assert.doesNotMatch(body, /billing\.ts|type="checkbox"/);
  }
});

test("pending audit entries take priority over review hints and are never flushed by a handoff", () => {
  const root = fixture();
  initializeFixture(root);
  const db = new AtlasDatabase(root);
  try {
    db.transaction(() => stageLedgerEntry(root, db, { kind: "handoff_fixture", actionId: "pending", payload: {} }));
  } finally {
    db.close();
  }
  const before = readFileSync(ledgerPath(root));
  for (const args of [
    ["health", "--brief"],
    ["handoff", "billing"],
  ]) {
    const text = run(root, args);
    assert.match(text, /WARNING .*ledger-outbox/);
    assert.match(text, /Inspect the pending audit entries/);
    assert.doesNotMatch(text, /Check the evidence with a human reviewer/);
  }
  assert.deepEqual(readFileSync(ledgerPath(root)), before);

  commitFile(root, "src/payments/retry.ts", "export const retryLimit = 3;\n", "Add retries");
  const changed = JSON.parse(run(root, ["handoff", "billing", "--json"], 2)) as Handoff;
  assert.equal(changed.health.indexed, false);
  assert.ok(changed.health.critical.includes("evidence-locator-integrity"));
  assert.match(changed.health.guidance, /^Stop\./);
  assert.equal(changed.navigation.available, false);
  assert.deepEqual(changed.navigation.files, []);
  assert.deepEqual(changed.navigation.tests, []);
  assert.deepEqual(readFileSync(ledgerPath(root)), before);
});

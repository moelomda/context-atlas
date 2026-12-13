import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import "./source-loader.mjs";

const { initializeConfig } = await import("../src/core/config.ts");
const { buildContextPack } = await import("../src/core/context-pack.ts");
const { buildHandoff } = await import("../src/core/handoff.ts");
const { syncRepository } = await import("../src/core/ingest.ts");
const { approveProposal, listProposals } = await import("../src/core/proposals.ts");
const { getEvidenceRecord, getOverview } = await import("../src/core/query.ts");

test("A new commit can make a reviewed handoff stale", (t) => {
  // This test runs in its own process. Never inherit a caller's index, worktree, hooks or signing configuration.
  for (const key of Object.keys(process.env)) {
    if (/^GIT_/i.test(key)) Reflect.deleteProperty(process.env, key);
  }
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  const root = mkdtempSync(path.join(tmpdir(), "context-atlas-demo-"));
  process.env.GIT_CONFIG_GLOBAL = path.join(root, "no-global-config");
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const run = (binary, ...args) => execFileSync(binary, args, { cwd: root, encoding: "utf8", windowsHide: true }).trim();
  const git = (...args) => run("git", ...args);
  git("init", "--template=", "--initial-branch=main");
  // Git can expand Windows short names in TEMP. Compare directory identities across aliases.
  const expected = statSync(root, { bigint: true });
  const actual = statSync(git("rev-parse", "--show-toplevel"), { bigint: true });
  assert.equal(actual.dev, expected.dev);
  assert.equal(actual.ino, expected.ino);
  git("config", "--local", "user.name", "Atlas Demo");
  git("config", "--local", "user.email", "demo@example.invalid");

  const implementation = "src/billing.mjs";
  const check = "tests/billing.test.mjs";
  mkdirSync(path.join(root, "src"));
  mkdirSync(path.join(root, "tests"));
  function commitLimit(limit) {
    writeFileSync(path.join(root, implementation), `export const canRetry = (attempts) => attempts < ${limit};\n`);
    writeFileSync(
      path.join(root, check),
      [
        'import assert from "node:assert/strict";',
        'import { canRetry } from "../src/billing.mjs";',
        `assert.equal(canRetry(${limit - 1}), true);`,
        `assert.equal(canRetry(${limit}), false);`,
        "",
      ].join("\n"),
    );
    run(process.execPath, check);
    git("add", "--", implementation, check);
    git("commit", "-m", `Allow ${limit} billing retries`);
    return git("rev-parse", "HEAD");
  }

  console.log("Synthetic test only. The review is simulated inside a temporary Git repository.");
  const first = commitLimit(2);
  initializeConfig(root, "Demo Shop");
  syncRepository(root);
  const [proposal] = listProposals(root, "pending");
  assert.match(proposal.summary, /Allow 2 billing retries/);
  const evidence = getEvidenceRecord(root, proposal.evidenceIds[0]);
  assert.equal(evidence.locator, `git:${first}`);
  assert.equal(evidence.validation.outcome, "verified");
  assert.equal(getOverview(root).assertions.overview.settled, false);
  approveProposal(root, proposal.id, "Simulated review of the synthetic two-retry commit.", "human:demo-fixture");
  const reviewed = getOverview(root);
  assert.equal(reviewed.summary, proposal.summary);
  assert.equal(reviewed.summaryAuthority, "human-reviewed");
  assert.equal(reviewed.assertions.overview.settled, true);
  assert.equal(reviewed.assertions.overview.status, "current");
  console.log(`1. ${first.slice(0, 12)}  ${reviewed.assertions.overview.status.toUpperCase()}  ${git("log", "-1", "--format=%s")}`);

  const task = "Change billing retries";
  const second = commitLimit(3);
  const blocked = buildHandoff(root, task);
  assert.equal(blocked.health.verdict, "blocked");
  assert.equal(blocked.navigation.available, false);
  assert.deepEqual(blocked.navigation.files, []);
  assert.deepEqual(blocked.navigation.tests, []);
  const changed = getOverview(root).assertions.overview;
  assert.equal(changed.status, "stale");
  assert.equal(changed.settled, false);
  assert.equal(changed.repository.synchronized, false);
  assert.match(changed.reason, /Repository HEAD changed/);
  console.log(`2. ${second.slice(0, 12)}  ${git("log", "-1", "--format=%s")}  (both revisions passed their tests)`);
  console.log(`   Old review: ${changed.status.toUpperCase()}. ${changed.reason}`);

  syncRepository(root);
  const handoff = buildHandoff(root, task);
  assert.equal(handoff.health.indexed, true);
  assert.equal(handoff.health.overview, "not current");
  assert.deepEqual(handoff.navigation.files, [implementation]);
  assert.deepEqual(handoff.navigation.tests, [check]);
  const comparison = buildHandoff(root, "", { sinceReview: true });
  assert.equal(comparison.comparison.status, "compared");
  assert.equal(comparison.comparison.reviewedHead, first);
  assert.equal(comparison.head, second);
  assert.deepEqual(comparison.navigation.files, [implementation]);
  assert.deepEqual(comparison.navigation.tests, [check]);
  const pack = buildContextPack(root, task);
  assert.equal(pack.repository.synchronized, true);
  assert.equal(pack.repository.indexedHead, second);
  assert.equal(pack.claims.overview.status, "stale");
  assert.equal(pack.claims.overview.settled, false);
  assert.equal(pack.safety.override, null);
  assert.match(pack.markdown, /STALE — HISTORICAL ONLY/);
  console.log(`3. After sync: index at ${second.slice(0, 12)}, old review still ${pack.claims.overview.status.toUpperCase()}.`);
  console.log(`   Handoff: ${blocked.health.verdict.toUpperCase()} before sync. Index current, review still required after sync.`);
  console.log(`   handoff --since-review found ${comparison.comparison.visibleCount} visible changes against ${first.slice(0, 12)}.`);
  console.log(`   Task: ${pack.task}. Inspect these paths before reviewing a replacement:`);
  const pointers = pack.markdown.split("\n").filter((line) => line.includes("Matching file paths (inventory only"));
  for (const file of [implementation, check]) {
    assert.ok(
      pointers.some((line) => line.includes(JSON.stringify(file))),
      `Missing pack pointer for ${file}`,
    );
    console.log(`   ${file}`);
  }
  console.log(`   Pack excerpt, navigation only. Warnings: ${pack.warnings.length}. Exclusions: ${pack.selection.exclusions.length}.`);
});
